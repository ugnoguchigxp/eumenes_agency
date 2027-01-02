import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { preconnectPerson } from "../client.ts";
import { createHaikuClient } from "../haiku.ts";
import type { ToolTurnRequest } from "../luna.ts";
import { backgroundPrompt } from "../phases/context.ts";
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
const body = (text: string) => ({ type: "text", text }) as const;
const cache = { type: "ephemeral", ttl: "5m" } as const;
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
test("only direct Haiku CLI connections are prepared, with no credentials or model request", () => {
	const model = "claude-haiku-5-5";
	const env = { CLAUDE_API_KEY: "placeholder" };
	const calls: unknown[] = [];
	const connect = (...args: unknown[]) => {
		calls.push(args);
	};
	preconnectPerson(model, {}, connect);
	preconnectPerson("gpt-6-luna", env, connect);
	preconnectPerson(
		model,
		{ ...env, https_proxy: "https://example.org" },
		connect,
	);
	preconnectPerson(
		model,
		{ ...env, ANTHROPIC_BASE_URL: "https://example.org" },
		connect,
	);
	preconnectPerson(model, env, connect);
	expect(calls).toEqual([["https://api.anthropic.com"]]);
	expect(() =>
		preconnectPerson(model, env, () => {
			throw Error("offline");
		}),
	).not.toThrow();
});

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
	for (const req of requests) {
		expect(req.cache_control).toEqual(cache);
		expect(req.tools?.[0]?.cache_control).toEqual(cache);
		expect(req.system).toEqual([
			{ ...body(base.instructions), cache_control: cache },
		]);
	}
	expect(requests[1]?.messages[0]).toEqual(requests[0]?.messages[0]);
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
test("Haiku marks only current shared prefixes and keeps dynamic context out of history", async () => {
	const { luna, requests, replies } = fixture();
	const prefix = "常に使う指示";
	const request: ToolTurnRequest = {
		...base,
		cachePrefix: { tools: 1, instructions: prefix, history: 2 },
		instructions: prefix + "\n今回だけの指示",
		tools: [
			...base.tools,
			{
				name: "extra",
				description: "今回だけ",
				parameters: { type: "object" },
			},
		],
		input: [
			{ role: "user", content: "以前の質問" },
			{ role: "assistant", content: "以前の返答" },
			{ role: "user", content: "参考資料" },
			...base.input,
		],
		onProgress: () => {},
	};
	replies.push({ content: [body("回答")] }, { content: [body("別件")] });
	await luna.completeTools(request, signal());
	const sent = requests[0]!;
	expect(sent.cache_control).toEqual(cache);
	expect(sent.tools?.[0]?.cache_control).toEqual(cache);
	expect(sent.tools?.[1]?.cache_control).toBeUndefined();
	expect(sent.system).toEqual([
		{ ...body(prefix), cache_control: cache },
		body("\n今回だけの指示"),
	]);
	expect(sent.messages).toEqual([
		{ role: "user", content: [body("以前の質問")] },
		{
			role: "assistant",
			content: [{ ...body("以前の返答"), cache_control: cache }],
		},
		{ role: "user", content: [body("参考資料"), body("資料を比較して")] },
	]);
	expect(JSON.stringify(request)).not.toContain("cache_control");
	// A stale boundary must never inject content into an independent request.
	await luna.completeTools(
		{ ...base, cachePrefix: request.cachePrefix!, tools: [] },
		signal(),
	);
	expect(requests[1]?.system).toEqual([
		{ ...body(base.instructions), cache_control: cache },
	]);
	expect(requests[1]?.messages).toEqual([
		{ role: "user", content: [body("資料を比較して")] },
	]);
	expect(requests[1]?.cache_control).toBeUndefined();
});
test("Haiku reserves writes before HTTP and settles reported reads and 5m writes, including streamed totals", async () => {
	const blocked = fixture(1);
	await expect(blocked.luna.completeTools(base, signal())).rejects.toThrow(
		"budget_insufficient",
	);
	expect(blocked.requests).toEqual([]);
	const { luna, store, replies, dir } = fixture();
	replies.push(
		{
			content: [body("回答")],
			usage: {
				input_tokens: 100,
				output_tokens: 20,
				cache_creation_input_tokens: 1000,
				cache_creation: {
					ephemeral_5m_input_tokens: 1000,
					ephemeral_1h_input_tokens: 0,
				},
			},
		},
		{
			content: [body("続き")],
			usage: {
				input_tokens: 100,
				output_tokens: 20,
				cache_creation_input_tokens: 200,
				cache_read_input_tokens: 1000,
			},
		},
	);
	const first = await luna.completeTools(base, signal());
	const next = await luna.completeTools(
		{ ...base, onProgress: () => {} },
		signal(),
	);
	expect(first.usd).toBeCloseTo(0.000145, 12);
	expect(next.usd).toBeCloseTo(0.000055, 12);
	expect(store.spentUsd()).toBeCloseTo(0.0002, 12);
	expect(store.usageSummary().reservedUsd).toBe(0);
	for (const snapshot of [store, createPersonStore(dir)])
		expect(snapshot.usageSummary()).toMatchObject({
			inputTokens: 2400,
			cacheReadTokens: 1000,
			cacheWriteTokens: 1200,
		});
	const usage = readFileSync(join(dir, "usage.jsonl"), "utf8");
	expect(usage).not.toContain("資料を比較して");
	expect(JSON.parse(usage.trim().split("\n")[1]!)).toMatchObject({
		inputTokens: 1300,
		cacheReadTokens: 1000,
		cacheWriteTokens: 200,
		cacheWrite5mTokens: 200,
	});
});
test("Haiku reuses shared and complete Think instructions without marking the changing JSON prompt", async () => {
	const { luna, requests, replies } = fixture();
	const prefix = "共通の選択基準";
	const schema = z.strictObject({ next: z.number() });
	for (const [i, extra] of ["\n追加の基準", "\n更新された基準"].entries()) {
		replies.push({ content: [body('{"next":1}')] });
		const prompt = JSON.stringify({ now: i });
		await luna.completeStructured(
			{
				layer: "think",
				effort: "low",
				instructions: prefix + extra,
				cacheInstructionsPrefix: prefix,
				schema,
				schemaName: "think",
				prompt,
			},
			signal(),
		);
		expect(requests[i]?.system).toEqual([
			{ ...body(prefix), cache_control: cache },
			{ ...body(extra), cache_control: cache },
		]);
		expect(requests[i]?.messages).toEqual([{ role: "user", content: prompt }]);
		expect(requests[i]?.cache_control).toBeUndefined();
	}
});
test("background requests split only current references, preserving JSON and excluding the changing tail", async () => {
	const { luna, requests, replies } = fixture();
	const reference = {
		wiki: [{ id: "first", title: 'メモ",\n{"next":' + "資料".repeat(180) }],
	};
	const current = { goal: "今回だけ", now: 3 };
	const ctx = backgroundPrompt(reference, current);
	expect(ctx.prompt).toBe(JSON.stringify({ ...reference, ...current }));
	expect(ctx.cachePromptPrefix).toBeDefined();
	expect(
		backgroundPrompt({ wiki: [] }, current).cachePromptPrefix,
	).toBeUndefined();
	const schema = z.strictObject({ next: z.number() });
	for (const layer of ["think", "knowledge"] as const) {
		replies.push({ content: [body('{"next":1}')] });
		await luna.completeStructured(
			{
				...ctx,
				layer,
				schema,
				schemaName: "test",
				instructions: "指示",
				effort: "low",
			},
			signal(),
		);
		const parts = requests.at(-1)!.messages[0]!.content;
		expect(parts).toEqual([
			{ ...body(ctx.cachePromptPrefix!), cache_control: cache },
			body(ctx.prompt.slice(ctx.cachePromptPrefix!.length)),
		]);
		expect(
			JSON.parse(
				ctx.cachePromptPrefix! +
					"\n" +
					ctx.prompt.slice(ctx.cachePromptPrefix!.length),
			),
		).toEqual({ ...reference, ...current });
	}
	const request = {
		...ctx,
		layer: "think" as const,
		instructions: "指示",
		schema,
		schemaName: "test",
		effort: "low" as const,
	};
	replies.push({ content: [body('{"next":1}')] });
	await luna.completeStructured(
		{ ...request, prompt: JSON.stringify(current) },
		signal(),
	);
	expect(requests.at(-1)!.messages).toEqual([
		{ role: "user", content: JSON.stringify(current) },
	]);
	expect(JSON.stringify(requests.at(-1))).not.toContain("first");
});

test("Knowledge shares a reference block instead of history and leaves room for the tool-loop breakpoint", async () => {
	const { luna, requests, replies } = fixture();
	const ctx = backgroundPrompt(
		{ wiki: "橋の観測".repeat(100) },
		{ goal: "今回", now: 1 },
	);
	const firstUser = "<context>\n" + ctx.cachePromptPrefix!;
	const content = "<context>\n" + ctx.prompt + "\n</context>";
	for (const history of [0, 1]) {
		replies.push({ content: [body("確認")] });
		await luna.completeTools(
			{
				...base,
				layer: "knowledge",
				cachePrefix: { tools: 1, instructions: "日本語", history, firstUser },
				instructions: "日本語\n残り1件",
				input: [{ role: "user", content }],
			},
			signal(),
		);
		const sent = requests.at(-1)!;
		expect(JSON.stringify(sent).match(/"cache_control":/g)).toHaveLength(4);
		expect(sent.messages[0]!.content).toEqual(
			history === 0
				? [
						{ ...body(firstUser), cache_control: cache },
						body(content.slice(firstUser.length)),
					]
				: [{ ...body(content), cache_control: cache }],
		);
	}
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
test("a tool-capable Haiku round previews text before completion and commits exactly once", async () => {
	const { luna, replies, store } = fixture();
	const writes: string[] = [];
	const out = createTurnOutput({ isTTY: true, write: (s) => writes.push(s) });
	const visible = () => Bun.stripANSI(writes.join("").split("\x1b[J").at(-1)!);
	const answer = "朝の空\n青い光";
	replies.push({
		events: [textDelta("朝の空"), textDelta("\n青い光")],
		content: [body(answer)],
	});
	out.begin();
	try {
		const frames: string[] = [];
		const result = await luna.completeTools(
			{
				...base,
				onProgress(e) {
					out.progress(e);
					expect(store.usageSummary().calls).toBe(0);
					frames.push(visible());
				},
			},
			signal(),
		);
		expect(frames[0]).toContain("[生成中] 朝の空");
		expect(frames[0]).not.toContain("青い光");
		expect(frames[1]).toContain("青い光");
		expect(frames[1]).not.toContain("JARVIS>");
		out.finish(result.text);
		expect(visible()).toBe("JARVIS> " + answer + "\n");
		expect(store.usageSummary().calls).toBe(1);
	} finally {
		out.finish();
	}
});

test("tool use discards the preview immediately and suppresses subsequent blocks", async () => {
	const { luna, replies } = fixture();
	const tool = { type: "tool_use", id: "r", name: "read", input: {} };
	replies.push({
		events: [
			textDelta("仮の文"),
			{ type: "content_block_start", content_block: tool },
			{
				type: "content_block_delta",
				delta: { type: "input_json_delta", partial_json: "SECRET" },
			},
			textDelta("後続の文"),
		],
		content: [body("仮の文"), tool],
		stop_reason: "tool_use",
	});
	const events: unknown[] = [];
	await luna.completeTools(
		{ ...base, onProgress: (e) => events.push(e) },
		signal(),
	);
	expect(events).toEqual([
		{ kind: "preview", delta: "仮の文" },
		{ kind: "discard" },
	]);
});

test("a tool-capable follow-up previews only the decoded answer and never previews a pending report", async () => {
	const { luna, replies } = fixture();
	const value = '{"reply":"回答\\n\\ud83d\\ude00","status":"PRIVATE"}';
	for (const holdReport of [false, true]) {
		replies.push({
			content: [body(value)],
			events: [
				{
					type: "content_block_delta",
					delta: { type: "thinking_delta", thinking: "PRIVATE" },
				},
				...Array.from(value, textDelta),
			],
		});
		const text: string[] = [];
		await luna.completeTools(
			{
				...base,
				holdReport,
				replySchema: z.strictObject({ reply: z.string(), status: z.string() }),
				onProgress(e) {
					expect(e.kind).toBe("preview");
					if (e.kind === "preview") text.push(e.delta);
				},
			},
			signal(),
		);
		expect(text.join("")).toBe(holdReport ? "" : "回答\n😀");
	}
});

test("preview is bounded on small terminals, sanitized, and cleared on cancellation or withdrawal", () => {
	const writes: string[] = [];
	const out = createTurnOutput({
		isTTY: true,
		columns: 24,
		rows: 4,
		write: (s) => writes.push(s),
	});
	out.begin();
	out.progress({
		kind: "preview",
		delta: "改行\n長文".repeat(30) + "\x07終わり",
	});
	const rows = Bun.stripANSI(writes.at(-1)!).split("\r\n");
	expect(rows).toHaveLength(3);
	expect(rows.every((r) => Bun.stringWidth(r) < 24)).toBeTrue();
	expect(writes.join("")).not.toContain("\x07");
	out.discard();
	expect(writes.at(-1)).toBe("\r\x1b[2A\x1b[J");
	out.progress({ kind: "preview", delta: "中断" });
	out.finish();
	expect(writes.at(-1)).toBe("\r\x1b[J");
	expect(writes.join("")).not.toContain("JARVIS>");
});

test("tool preparation replaces a preview with status and leaves one final reply", () => {
	const writes: string[] = [];
	const out = createTurnOutput({ isTTY: true, write: (s) => writes.push(s) });
	out.begin();
	try {
		out.progress({ kind: "preview", delta: "一時表示" });
		out.progress({ kind: "discard" });
		const visible = () =>
			Bun.stripANSI(writes.join("").split("\x1b[J").at(-1)!);
		expect(visible()).toContain("処理中");
		expect(visible()).not.toContain("一時表示");
		out.progress({ kind: "tool", name: "wiki_read" });
		out.progress({ kind: "preview", delta: "最終" });
		out.progress({ kind: "preview", delta: "回答" });
		expect(visible()).toContain("最終回答");
		out.finish("最終回答");
		expect(visible()).toBe("JARVIS> 最終回答\n");
	} finally {
		out.finish();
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
	expect(requests[0]?.system).toEqual([
		{ ...body("選択"), cache_control: cache },
	]);
	expect(requests[0]?.cache_control).toBeUndefined();
	expect(requests[0]?.messages).toEqual([{ role: "user", content: "次" }]);
	expect(store.usageSummary()).toMatchObject({ calls: 1, reservedUsd: 0 });
	await expect(luna.completeTools(base, signal())).rejects.toThrow(
		"missing_usage",
	);
	expect(store.usageSummary().reservedUsd).toBeGreaterThan(0);
});
test("Haiku accounts for every search and deduplicates the sources", async () => {
	const blocked = fixture(1);
	await expect(blocked.luna.webSearch("test", signal())).rejects.toThrow(
		"budget_insufficient",
	);
	expect(blocked.requests).toEqual([]);
	const { luna, replies, store, requests } = fixture();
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
	expect(requests[0]?.system).toMatchObject([{ cache_control: cache }]);
	expect(requests[0]?.messages).toEqual([{ role: "user", content: "test" }]);
});
