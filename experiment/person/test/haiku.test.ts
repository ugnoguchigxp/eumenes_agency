import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { createHaikuClient } from "../haiku.ts";
import type { ToolTurnRequest } from "../luna.ts";
import { createPersonRuntime } from "../runtime.ts";
import { createSandbox } from "../sandbox.ts";
import { createPersonStore } from "../store.ts";
import { createTurnOutput } from "../turn-output.ts";
import { defaultPersonConfig } from "../types.ts";
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const body = (text: string) => ({ type: "text", text });
const textDelta = (text: string) => ({
	type: "content_block_delta",
	delta: { type: "text_delta", text },
});
const base: ToolTurnRequest = {
	layer: "executive",
	effort: "medium",
	instructions: "日本語",
	input: [{ role: "user", content: "資料を比較して" }],
	tools: [
		{ name: "read", description: "読む", parameters: { type: "object" } },
	],
};
function fixture(maxUsd = 4) {
	const dir = mkdtempSync(join(tmpdir(), "person-haiku-"));
	dirs.push(dir);
	const store = createPersonStore(dir);
	const model = defaultPersonConfig(dir).model;
	const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
	const replies: (Record<string, unknown> & { events?: unknown[] })[] = [];
	function response(params: Anthropic.MessageCreateParamsNonStreaming) {
		requests.push(params);
		const next = replies.shift();
		if (!next) throw Error("unexpected call");
		const { events = [], ...fields } = next;
		return {
			events,
			message: {
				id: "msg" + requests.length,
				model,
				stop_reason: "end_turn",
				usage: { input_tokens: 40, output_tokens: 20 },
				...fields,
			},
		};
	}
	const client = {
		messages: {
			create: async (params: Anthropic.MessageCreateParamsNonStreaming) =>
				response(params).message,
			stream: (params: Anthropic.MessageCreateParamsNonStreaming) => {
				let listener: (event: unknown) => void = () => {};
				return {
					on: (event: string, callback: typeof listener) => {
						if (event === "streamEvent") listener = callback;
					},
					async finalMessage() {
						const { events, message } = response(params);
						for (const item of events) listener(item);
						return message;
					},
				};
			},
		},
	} as unknown as Anthropic;
	const luna = createHaikuClient({
		client,
		store,
		model,
		maxUsd,
		today: () => "2027-01-02",
	});
	return { luna, store, requests, replies, dir };
}
test("Haiku keeps concurrent tool results together and preserves IDs, output order and the next response", async () => {
	const { luna, replies, requests, store } = fixture();
	replies.push(
		{
			stop_reason: "tool_use",
			content: ["A", "B"].map((id) => ({
				type: "tool_use",
				name: "read",
				id,
				input: { path: id + ".txt" },
			})),
		},
		{ content: [body("結果")] },
	);
	const first = await luna.completeTools(base, signal());
	expect(first.toolCalls.map((c) => c.id)).toEqual(["A", "B"]);
	const next = await luna.completeTools(
		{
			...base,
			input: [
				...base.input,
				...first.opaqueOutput,
				...first.toolCalls.map((c) => ({
					type: "function_call_output" as const,
					call_id: c.id,
					output: c.id + "の内容",
				})),
			],
		},
		signal(),
	);
	expect(next.text).toBe("結果");
	expect(requests[1]).toMatchObject({
		model: "claude-haiku-5-5",
		output_config: { effort: "medium" },
		messages: [
			{ role: "user", content: [body("資料を比較して")] },
			{
				role: "assistant",
				content: [
					{ type: "tool_use", id: "A", name: "read", input: { path: "A.txt" } },
					{ type: "tool_use", id: "B", name: "read", input: { path: "B.txt" } },
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "A", content: "Aの内容" },
					{ type: "tool_result", tool_use_id: "B", content: "Bの内容" },
				],
			},
		],
	});
	expect(store.usageSummary()).toMatchObject({ calls: 2, reservedUsd: 0 });
});
test("Haiku displays only the reply field of a structured response, withholding unverified reports and hidden blocks", async () => {
	for (const holdReport of [true, false]) {
		const { replies, luna } = fixture();
		const deltas: string[] = [];
		const content = JSON.stringify({ reply: "文章です", returned: true });
		replies.push({
			content: [body(content)],
			events: [
				{
					type: "content_block_delta",
					delta: { type: "thinking_delta", thinking: "PRIVATE" },
				},
				...Array.from(content, textDelta),
			],
		});
		const out = await luna.completeTools(
			{
				...base,
				tools: [],
				holdReport,
				replySchema: z.strictObject({
					reply: z.string(),
					returned: z.boolean(),
				}),
				onProgress: (event) => {
					if (event.kind === "reply") deltas.push(event.delta);
				},
			},
			signal(),
		);
		expect(out.text).toBe(content);
		expect(deltas.join("")).toBe(holdReport ? "" : "文章です");
	}
});
test("Haiku displays the research answer once when the same text precedes a Wiki write", async () => {
	const { dir, replies, requests, luna, store } = fixture();
	const user = "由来を深掘りしたい";
	const answer = "複数の起源説があります。\n発明者は特定できませんでした。";
	const tool = {
		type: "tool_use",
		name: "wiki_write",
		id: "save-origin",
		input: { id: "origin", title: "起源説", body: answer, summary: "起源説" },
	};
	replies.push(
		{
			stop_reason: "tool_use",
			content: [body(answer), tool],
			events: [
				textDelta(answer),
				{ type: "content_block_start", content_block: tool },
			],
		},
		{ content: [body(answer)], events: [textDelta(answer)] },
	);
	const writes: string[] = [];
	const display = createTurnOutput({ write: (text) => writes.push(text) });
	const runtime = createPersonRuntime({
		store,
		config: defaultPersonConfig(dir),
		luna,
		sandbox: createSandbox(store.sandboxDir),
		onProgress: display.progress,
		emit(ev) {
			if (ev.type === "user_turn_start") display.begin();
			if (ev.type === "executive_tool") display.line(ev.summary);
			if (ev.type === "user_turn_end") display.finish(ev.reply);
		},
	});
	expect((await runtime.executive.handleUserTurn(user, signal())).reply).toBe(
		answer,
	);
	const visible = Bun.stripANSI(writes.join(""));
	expect(visible).toContain(`wiki_write: origin\nJARVIS> ${answer}\n`);
	expect(visible.match(/JARVIS>/gu)).toHaveLength(1);
	expect(store.recentChat().map((m) => m.text)).toEqual([user, answer]);
	expect(store.readWiki("origin")?.body).toBe(answer);
	expect(requests).toHaveLength(2);
});
test("Haiku validates the structure after settling usage and reserves funds before sending", async () => {
	const blocked = fixture(0.00001);
	await expect(blocked.luna.completeTools(base, signal())).rejects.toThrow(
		"budget_insufficient",
	);
	expect(blocked.requests).toEqual([]);
	const { luna, requests, replies, store } = fixture();
	replies.push(
		{ content: [body('{"next":0}')] },
		{ usage: undefined, content: [body("out")] },
	);
	await expect(
		luna.completeStructured(
			{
				layer: "think",
				effort: "low",
				instructions: "選択",
				prompt: "次",
				schema: z.strictObject({ next: z.number().positive() }),
				schemaName: "test",
			},
			signal(),
		),
	).rejects.toThrow("structured_output_invalid");
	expect(requests[0]?.output_config?.format?.type).toBe("json_schema");
	expect(store.usageSummary()).toMatchObject({ calls: 1, reservedUsd: 0 });
	await expect(luna.completeTools(base, signal())).rejects.toThrow(
		"missing_usage",
	);
	expect(store.usageSummary().reservedUsd).toBeGreaterThan(0);
});
test("Haiku accounts for every search and deduplicates the sources", async () => {
	const { luna, replies, store } = fixture();
	const article = { title: "調査", url: "https://example.org/doc" };
	replies.push({
		usage: {
			input_tokens: 100,
			output_tokens: 100,
			server_tool_use: { web_search_requests: 2 },
		},
		content: [
			{ type: "web_search_tool_result", content: [article] },
			{
				...body("確認"),
				citations: [{ type: "web_search_result_location", ...article }],
			},
		],
	});
	expect(await luna.webSearch("test", signal())).toEqual({
		summary: "確認",
		sources: [article],
	});
	expect(store.spentUsd()).toBeCloseTo(0.02006, 7);
});
