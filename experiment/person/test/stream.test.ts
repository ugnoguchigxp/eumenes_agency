import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type OpenAI from "openai";
import { createLunaClient } from "../luna.ts";
import { createPersonRuntime } from "../runtime.ts";
import { createSandbox } from "../sandbox.ts";
import { createPersonStore } from "../store.ts";
import { createTurnOutput } from "../turn-output.ts";
import { defaultPersonConfig } from "../types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const text = (delta: string) => ({ type: "response.output_text.delta", delta });
const summary = (delta: string) => ({
	type: "response.reasoning_summary_text.delta",
	delta,
});
const message = (body: string) => ({
	type: "message",
	content: [{ type: "output_text", text: body }],
});
const complete = (...items: unknown[]) => ({
	type: "response.completed",
	response: {
		model: "gpt-6-luna",
		id: "response",
		status: "completed",
		output: items,
		usage: {
			input_tokens: 10,
			input_tokens_details: { cached_tokens: 0 },
			output_tokens: 3,
			output_tokens_details: { reasoning_tokens: 0 },
		},
	},
});
function fixture(summaryEnabled = true) {
	const dir = mkdtempSync(join(tmpdir(), "person-stream-"));
	dirs.push(dir);
	const store = createPersonStore(dir);
	const config = { ...defaultPersonConfig(dir), model: "gpt-6-luna" };
	const writes: string[] = [];
	const display = createTurnOutput({ write: (s) => writes.push(s) });
	const visible = () => Bun.stripANSI(writes.join(""));
	const calls: {
		stream?: boolean;
		reasoning: { summary?: string };
		input: unknown;
	}[] = [];
	const responses: AsyncGenerator<unknown>[] = [];
	const client = {
		responses: {
			create: async (params: (typeof calls)[number]) => {
				calls.push(params);
				const next = responses.shift();
				if (!next) throw Error("unexpected model call");
				return next;
			},
		},
	} as unknown as OpenAI;
	const luna = createLunaClient({
		client,
		summaryEnabled,
		model: config.model,
		store,
		maxUsd: 1,
		today: () => "2027-01-01",
	});
	const runtime = createPersonRuntime({
		store,
		config,
		luna,
		sandbox: createSandbox(store.sandboxDir),
		onProgress: display.progress,
		emit(ev) {
			if (ev.type === "user_turn_start") display.begin();
			if (ev.type === "executive_tool") display.line(ev.summary);
			if (ev.type === "user_turn_end") display.finish(ev.reply);
		},
	});
	const ask = (s: string) =>
		runtime.executive.handleUserTurn(s, new AbortController().signal);
	const trace = () => readFileSync(join(dir, "trace.jsonl"), "utf8");
	return { display, visible, store, calls, responses, ask, trace, runtime };
}

test("live summary and answer precede completion, without leaking private events or duplicating history", async () => {
	const { visible, store, calls, responses, ask, trace } = fixture();
	responses.push(
		(async function* () {
			expect(visible()).toContain("考えています");
			yield { type: "response.reasoning_text.delta", delta: "PRIVATE" };
			yield summary("要点を");
			expect(visible()).toContain("要点を");
			yield summary("整理中");
			yield text("  最初");
			expect(visible()).toContain("JARVIS> 最初");
			expect(store.recentChat().map((m) => m.role)).toEqual(["user"]);
			yield text(" \n");
			yield text("次の行");
			yield complete(message("最初 \n次の行"));
		})(),
	);
	expect((await ask("教えて")).reply).toBe("最初 \n次の行");
	expect(visible()).toContain(
		"[思考要約] 要点を整理中\nJARVIS> 最初 \n次の行\n",
	);
	expect(visible().match(/JARVIS>/gu)).toHaveLength(1);
	expect(visible()).not.toContain("PRIVATE");
	expect(trace()).not.toContain("要点を");
	expect(trace().match(/user_turn_end/gu)).toHaveLength(1);
	expect(store.recentChat().map((m) => m.text)).toEqual([
		"教えて",
		"最初 \n次の行",
	]);
	expect(calls).toHaveLength(1);
	expect(calls[0]?.stream).toBeTrue();
	expect(store.usageSummary().calls).toBe(1);
	expect(store.spentUsd()).toBeGreaterThan(0);
});

test("tool rounds display progress, keep arguments private, and continue with the tool output", async () => {
	const { visible, calls, responses, ask, store } = fixture();
	const tool = {
		type: "function_call",
		name: "memory_search",
		call_id: "q1",
		arguments: '{"query":"研究"}',
	};
	responses.push(
		(async function* () {
			yield {
				type: "response.output_item.added",
				item: { type: "message", phase: "commentary" },
			};
			yield text("調べます");
			yield { type: "response.output_item.added", item: tool };
			yield {
				type: "response.function_call_arguments.delta",
				delta: "PRIVATE_ARGS",
			};
			yield complete(tool);
		})(),
		(async function* () {
			expect(visible()).toContain("記憶を検索中");
			expect(JSON.stringify(calls[1]?.input)).toContain("function_call_output");
			yield text("結果");
			yield complete(message("結果です"));
		})(),
	);
	await ask("前の研究は？");
	expect(visible()).toContain("JARVIS> 結果です");
	expect(visible().match(/JARVIS>/gu)).toHaveLength(1);
	expect(visible()).not.toContain("PRIVATE_ARGS");
	expect(store.usageSummary().calls).toBe(2);
});

test("a pending question streams only the reply, even across JSON escape and surrogate boundaries", async () => {
	const { visible, responses, ask, store } = fixture();
	store.appendChat({
		role: "proactive",
		purpose: "question",
		refs: [],
		text: "どの絵？",
		at: 1,
		askId: "ask-a",
	});
	const encoded =
		'{"reply":"青い\\n\\\"空\\\"\\ud83d\\ude00","answer":"answered"}';
	responses.push(
		(async function* () {
			for (const c of encoded) yield text(c);
			expect(visible()).toContain('青い\n"空"😀');
			expect(store.openQuestion()).not.toBeNull();
			yield complete(message(encoded));
		})(),
	);
	expect((await ask("空")).reply).toBe('青い\n"空"😀');
	expect(store.openQuestion()).toBeNull();
	expect(visible()).not.toMatch(/"reply"|answered|\\u|�/u);
});

test("a promised result is displayed once, after the report selection has been validated", async () => {
	const { visible, store, calls, responses, ask } = fixture();
	const report = {
		requestId: "task",
		resultRef: "wiki:note",
		resultRevision: "1",
	};
	const a = store.enqueueAsk({
		kind: "share",
		topic: "試作",
		text: "比較結果",
		whyForUser: "報告",
		origin: "verified",
		report,
	}).ask!;
	const encoded = JSON.stringify({ reply: "以上です", reportId: a.id });
	responses.push(
		(async function* () {
			yield summary("HIDDEN");
			yield text(encoded);
			expect(visible()).not.toMatch(
				/HIDDEN|JARVIS|比較結果|以上です|reportId/u,
			);
			yield complete(message(encoded));
		})(),
	);
	await ask("比較は？");
	expect(calls[0]?.reasoning.summary).toBeUndefined();
	expect(visible()).toContain("JARVIS> 比較結果\n以上です");
	expect(store.recentChat().at(-1)?.report).toEqual(report);
	expect(store.draftAsks()).toHaveLength(0);
});

test("a truncated stream never silently commits a partial reply or retries", async () => {
	const { responses, ask, store, display, visible, calls } = fixture();
	responses.push(
		(async function* () {
			yield text("途中");
		})(),
	);
	await expect(ask("未完了")).rejects.toThrow("途中で終了");
	display.finish();
	expect(store.recentChat().map((m) => m.role)).toEqual(["user"]);
	expect(calls).toHaveLength(1);
	expect(visible().endsWith("途中\n")).toBeTrue();
	expect(display.active).toBeFalse();
});

test("disabling summaries keeps real text deltas, including whitespace and sanitized control characters", async () => {
	const { visible, store, calls, responses, ask } = fixture(false);
	responses.push(
		(async function* () {
			yield summary("HIDDEN");
			yield text("言葉");
			yield text(" ");
			yield text("を\x07");
			expect(visible()).toContain("JARVIS> 言葉 を");
			yield complete(message("言葉 を\x07選ぶ"));
		})(),
	);
	await ask("一言");
	expect(calls[0]?.stream).toBeTrue();
	expect(calls[0]?.reasoning.summary).toBeUndefined();
	expect(visible()).not.toContain("HIDDEN");
	expect(visible()).not.toContain("\x07");
	expect(visible()).toContain("言葉 を選ぶ");
	expect(store.recentChat().at(-1)?.text).toBe("言葉 を\x07選ぶ");
});

test("a response that was cut off by a limit records usage but not a successful chat answer", async () => {
	const { responses, ask, store, display } = fixture();
	responses.push(
		(async function* () {
			yield text("まだ");
			const end = complete(message("まだ"));
			yield {
				type: "response.incomplete",
				response: {
					...end.response,
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
				},
			};
		})(),
	);
	await expect(ask("長い話")).rejects.toThrow("max_output_tokens");
	display.finish();
	expect(store.usageSummary().calls).toBe(1);
	expect(store.recentChat().map((m) => m.role)).toEqual(["user"]);
});
