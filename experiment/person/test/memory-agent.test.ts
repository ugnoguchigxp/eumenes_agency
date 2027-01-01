import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LunaClient } from "../luna.ts";
import { createPersonRuntime } from "../runtime.ts";
import { createSandbox } from "../sandbox.ts";
import { createPersonStore } from "../store.ts";
import { rankByRelevance } from "../search.ts";
import { defaultPersonConfig } from "../types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(now = () => 123) {
	const dir = mkdtempSync(join(tmpdir(), "person-memory-agent-"));
	dirs.push(dir);
	const store = createPersonStore(dir);
	const replies: string[] = [];
	const jobs: {
		signal: AbortSignal;
		prompt: string;
		finish: (text: string) => void;
	}[] = [];
	const luna: LunaClient = {
		async completeTools(r) {
			replies.push(JSON.stringify(r.input));
			return { text: "了解", toolCalls: [], opaqueOutput: [], usd: 0 };
		},
		async completeStructured(r, signal) {
			if (r.layer === "think")
				return {
					usd: 0,
					value: {
						thought: "休憩",
						userFocus: "",
						goal: "",
						nextAction: "rest",
						targetInterestId: null,
						targetKnowledgeUnknownId: null,
					} as never,
				};
			if (r.schemaName !== "memory_consolidation") throw Error(r.schemaName);
			const id = store.latestUserId();
			// Intentionally ignore cancellation like a late network response.
			const text = await new Promise<string>((finish) =>
				jobs.push({ signal, prompt: r.prompt, finish }),
			);
			return {
				usd: 0,
				value: r.schema.parse({
					summary: "完了",
					upserts: [
						{
							subject: "user",
							origin: "user",
							text,
							replaceId: null,
							refs: [id],
							tags: [],
						},
					],
					newUnknowns: [{ topic: "休日", question: "休日は？", why: "関心" }],
					resolvedUnknownIds: [],
				}),
			};
		},
		async webSearch() {
			throw Error("unexpected search");
		},
	};
	const runtime = createPersonRuntime({
		store,
		sandbox: createSandbox(store.sandboxDir),
		luna,
		config: defaultPersonConfig(dir),
		now,
		emit: () => {},
	});
	return { dir, store, runtime, replies, jobs };
}

test("foreground turns and Think complete before memory, even at the same timestamp", async () => {
	const { runtime, replies, jobs, store } = fixture();
	expect(await runtime.submitUserMessage("私は紅茶が好き")).toBe("了解");
	await tick();
	expect(jobs).toHaveLength(1);
	await runtime.drive.step(new AbortController().signal);
	expect(jobs).toHaveLength(1);
	expect(await runtime.submitUserMessage("訂正。緑茶のほうが好き")).toBe(
		"了解",
	);
	expect(replies[1]).toContain("私は紅茶が好き");
	expect(jobs[0]!.signal.aborted).toBe(true);
	await tick();
	expect(jobs).toHaveLength(1);
	jobs[0]!.finish("古い好み");
	await tick();
	expect(store.userMemories()).toHaveLength(0);
	expect(store.openUnknowns()).toHaveLength(0);
	expect(jobs).toHaveLength(2);
	expect(jobs[1]!.prompt).toContain("訂正。緑茶");
	jobs[1]!.finish("緑茶のほうが好き");
	await tick();
	expect(store.userMemories().map((x) => x.text)).toEqual(["緑茶のほうが好き"]);
	expect(store.openUnknowns()).toHaveLength(1);
	await runtime.drive.step(new AbortController().signal);
	await tick();
	expect(jobs).toHaveLength(2);
	await runtime.stop();
});

for (const op of ["forget", "correct", "pause", "stop"]) {
	test("an obsolete memory agent cannot commit after " + op, async () => {
		const { runtime, store, jobs } = fixture();
		const turn = store.appendChat({
			role: "user",
			text: "静かな場所で働く",
			refs: [],
			at: 0,
		});
		const old = store.addMemory({
			origin: "user",
			text: turn.text,
			refs: [turn.id],
		});
		await runtime.drive.step(new AbortController().signal);
		expect(jobs).toHaveLength(1);
		if (op === "forget") store.forgetMemories(old.id);
		if (op === "correct")
			store.upsertMemory({
				origin: "user",
				text: "カフェで働く",
				replaceId: old.id,
			});
		if (op === "pause") runtime.pause();
		if (op === "stop") await runtime.stop();
		jobs[0]!.finish("遅れて届いた記憶");
		await tick();
		expect(store.listMemories().map((m) => m.text)).toEqual(
			op === "forget" ? [] : [op === "correct" ? "カフェで働く" : turn.text],
		);
		expect(store.openUnknowns()).toEqual([]);
		await runtime.stop();
	});
}

test("same-source paraphrases keep the source, corrections and forget remove it across restarts", () => {
	const { store, dir } = fixture();
	const user = (text: string) =>
		store.appendChat({ role: "user", text, at: 1, refs: [] });
	const first = user("庭の花を描く");
	const m = store.addMemory({
		origin: "user",
		text: first.text,
		refs: [first.id],
	});
	const reword = store.upsertMemory({
		origin: "user",
		text: "庭の花の写生",
		replaceId: m.id,
		refs: [first.id],
	}).entry;
	expect(store.isSuppressed(m.id)).toBe(true);
	expect(store.isSuppressed(first.id)).toBe(false);
	expect(createPersonStore(dir).recentChat()).toEqual([first]);
	const next = user("いまは青空を描く");
	const current = store.upsertMemory({
		origin: "user",
		text: next.text,
		refs: [next.id],
		replaceId: reword.id,
	}).entry;
	expect(store.recentChat()).toEqual([next]);
	expect(store.searchMemories("庭の花")).toHaveLength(0);
	expect(store.searchMemories("青空")).toEqual([current]);
	store.forgetMemories(current.id);
	expect(createPersonStore(dir).recentChat()).toEqual([]);
	expect(store.searchMemories("青空")).toHaveLength(0);
});

test("indexed reads match lexical ranking, tags, subject, ties and bounded chat after reload", () => {
	const { store, dir } = fixture();
	for (let i = 0; i < 55; i++) {
		store.appendChat({ role: "user", text: String(i), refs: [], at: i });
		store.addMemory({
			subject: i % 2 ? "user" : "self",
			origin: "user",
			text: (i % 3 ? "庭の花" : "赤い花") + " " + i,
			tags: i % 5 ? ["FLOWER"] : ["rose"],
		});
		if (i === 8) {
			store.recentChat();
			store.searchMemories("庭の花");
		}
	}
	const cold = createPersonStore(dir);
	for (const limit of [2, 12, 32, 40])
		expect(store.recentChat(limit)).toEqual(cold.recentChat(limit));
	for (const subject of ["user", "self", undefined] as const) {
		const docs = store
			.listMemories()
			.filter((m) => !subject || m.subject === subject)
			.map((entry) => ({
				entry,
				text: entry.text + " " + entry.tags.join(" "),
			}));
		for (const query of [
			"庭の花",
			"赤い花",
			"庭の花 flower",
			"ＲＯＳＥ",
			"zebra",
			"",
		]) {
			const expected = rankByRelevance(query, docs, 7).map((d) => d.entry);
			expect(store.searchMemories(query, 7, subject)).toEqual(expected);
			expect(cold.searchMemories(query, 7, subject)).toEqual(expected);
		}
	}
	store.forgetMemories("rose");
	expect(store.searchMemories("rose")).toHaveLength(0);
	expect(store.searchMemories("flower")).toEqual(
		createPersonStore(dir).searchMemories("flower"),
	);
});

test("a short followup does not lose pending work, and a failed job retries on the next wakeup", async () => {
	const { runtime, jobs, store } = fixture();
	await runtime.submitUserMessage("午後は庭に出ています");
	await runtime.submitUserMessage("うん");
	await tick();
	expect(jobs).toHaveLength(1);
	expect(jobs[0]!.prompt).toContain("午後は庭");
	// The schema rejects an empty text. Nothing from that generation is saved.
	jobs[0]!.finish("");
	await tick();
	expect(store.listMemories()).toHaveLength(0);
	await runtime.drive.step(new AbortController().signal);
	expect(jobs).toHaveLength(2);
	jobs[1]!.finish("午後は庭に出る");
	await tick();
	expect(store.userMemories()).toHaveLength(1);
	await runtime.stop();
});

test("consolidation batches new user turns and notes, ignoring drafts and self chatter", async () => {
	let clock = 10;
	const { store, runtime, jobs } = fixture(() => clock);
	const run = async () => {
		runtime.drive.memory.request();
		await tick();
	};
	const user = (text: string) =>
		store.appendChat({ role: "user", text, at: clock, refs: [] });
	user("紅茶が好き");
	await run();
	jobs[0]!.finish("紅茶が好き");
	await tick();
	store.appendChat({
		role: "proactive",
		purpose: "share",
		text: "新しい発見",
		refs: [],
		at: clock,
	});
	await run();
	user("カップは青色");
	await run();
	expect(jobs).toHaveLength(1);
	store.writeWiki({ id: "tea", title: "抽出", body: "湯の温度" });
	await run();
	expect(jobs).toHaveLength(2);
	expect(jobs[1]!.prompt).toContain("カップは青色");
	jobs[1]!.finish("カップは青色");
	await tick();
	user("午後に飲む");
	await run();
	clock += 29999;
	await run();
	expect(jobs).toHaveLength(2);
	clock++;
	await run();
	expect(jobs).toHaveLength(3);
	jobs[2]!.finish("午後に飲む");
	await tick();
	await run();
	expect(jobs).toHaveLength(3);
	await runtime.stop();
});

test("a completed batch is not replayed on restart and a resolved question wakes the agent immediately", async () => {
	const { runtime, store, dir, jobs } = fixture();
	const first = store.appendChat({
		role: "user",
		text: "川の地図を集める",
		refs: [],
		at: 10,
	});
	runtime.drive.memory.request();
	expect(store.consolidatedUserId()).toBeNull();
	jobs[0]!.finish(first.text);
	await tick();
	await runtime.stop();
	const next = createPersonStore(dir);
	expect(next.consolidatedUserId()).toBe(first.id);
	let calls = 0;
	const engine = createPersonRuntime({
		store: next,
		sandbox: createSandbox(next.sandboxDir),
		config: defaultPersonConfig(dir),
		now: () => 30,
		emit: () => {},
		luna: {
			async completeStructured(r) {
				if (r.schemaName !== "memory_consolidation")
					throw Error("unexpected stage");
				calls++;
				return {
					value: r.schema.parse({
						summary: "回答",
						upserts: [],
						newUnknowns: [],
						resolvedUnknownIds: [],
					}),
					usd: 0,
				};
			},
			async completeTools() {
				throw Error("unexpected tool");
			},
			async webSearch() {
				throw Error("unexpected search");
			},
		},
	});
	engine.drive.memory.request();
	await tick();
	expect(calls).toBe(0);
	const q = next.appendChat({
		role: "proactive",
		purpose: "question",
		askId: "a",
		text: "どこの川？",
		at: 20,
		refs: [],
	});
	const answer = next.appendChat({
		role: "user",
		text: "多摩川",
		at: 21,
		refs: [],
	});
	next.appendChat({
		role: "assistant",
		text: "多摩川だね",
		refs: [],
		at: 22,
		resolution: {
			questionTurnId: q.id,
			replyTurnId: answer.id,
			status: "answered",
		},
	});
	engine.drive.memory.request();
	await tick();
	expect(calls).toBe(1);
	expect(next.consolidatedUserId()).toBe(answer.id);
	await engine.stop();
});
