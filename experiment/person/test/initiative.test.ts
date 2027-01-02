import { afterEach, test, expect } from "bun:test";
import {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	rmSync,
	symlinkSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { createPersonStore, resetPersonData } from "../store.ts";
import { createSandbox } from "../sandbox.ts";
import { createPersonRuntime } from "../runtime.ts";
import {
	createLunaClient,
	type LunaClient,
	type ToolTurnResult,
	type ToolTurnRequest,
} from "../luna.ts";
import {
	defaultPersonConfig,
	type AskDraft,
	type DriveEvent,
} from "../types.ts";
import { accept, settle } from "../research.ts";

const dirs: string[] = [];
function dir() {
	const d = mkdtempSync(join(tmpdir(), "initiative-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const done = (text = "了解"): ToolTurnResult => ({
	text,
	opaqueOutput: [],
	toolCalls: [],
	usd: 0,
});
const call = (name: string, args: unknown) => ({
	...done(""),
	toolCalls: [{ id: "call", name, arguments: JSON.stringify(args) }],
});
const note = {
	kind: "share",
	text: "窓辺に新しい花が咲いたよ",
	whyForUser: "庭の話",
	topic: "庭",
	origin: "self_thought",
} as const;
const gate = {
	quietUntil: null,
	userTyping: false,
	foregroundBusy: false,
	lastProactiveAt: null,
	lastAgentSpokeAt: null,
	unansweredProactive: 0,
};
const result = {
	status: "complete",
	summary: "合計は3,000円",
	remaining: "",
	waitMinutes: 0,
} as const;
const speech = {
	kind: "share",
	text: "川辺を歩くと小さな灯りが見えた。",
	topic: "物語",
	refs: [],
};

function setup(root = dir()) {
	const store = createPersonStore(root);
	const sandbox = createSandbox(store.sandboxDir);
	const calls: string[] = [];
	const events: DriveEvent[] = [];
	const inputs: string[] = [];
	const fields: string[][] = [];
	const state = {
		clock: 100000,
		think: {} as Record<string, unknown>,
		gate: "speak",
		gatePurpose: undefined as string | undefined,
		omitSelection: false,
		review: null as null | {
			intent?: "other" | "unclear" | "withdraw" | "keep";
			scope?: "one" | "all";
			targetQuote: string | null;
			remaining?: string;
		},
		reviews: [] as string[],
		noteFields: [] as string[],
		tools: async (_r: ToolTurnRequest) => done(),
		stage: (_name: string): unknown => {
			throw Error("unexpected stage " + _name);
		},
		emit: (_e: DriveEvent) => {},
	};
	const luna: LunaClient = {
		async completeTools(r) {
			calls.push(r.layer);
			inputs.push(JSON.stringify(r.input));
			return state.tools(r);
		},
		async completeStructured(r) {
			calls.push(r.schemaName);
			if (r.schemaName === "withdrawal_review" && state.review) {
				state.reviews.push(r.prompt);
				return {
					value: r.schema.parse({
						intent: state.review.intent ?? "withdraw",
						scope: state.review.scope ?? "one",
						targetQuote: state.review.targetQuote,
						remaining: state.review.remaining ?? null,
					}),
					usd: 0,
				};
			}
			if (r.schemaName === "optional_work_relevance")
				return { value: r.schema.parse({ relevant: true }), usd: 0 };
			if (r.layer === "memory")
				return {
					value: r.schema.parse({
						summary: "",
						upserts: [],
						newUnknowns: [],
						resolvedUnknownIds: [],
					}),
					usd: 0,
				};
			inputs.push(r.prompt);
			const shape = zodTextFormat(r.schema, r.schemaName).schema;
			if (r.layer === "think") fields.push(shape.required as string[]);
			if (r.schemaName === "knowledge_note_draft")
				state.noteFields = shape.required as string[];
			const candidate =
				r.layer === "gate" ? JSON.parse(r.prompt).candidates[0] : null;
			const value =
				r.layer === "think"
					? {
							nextAction: "rest",
							goal: "散歩",
							userFocus: "",
							thought: "散歩道の記録",
							targetInterestId: null,
							targetKnowledgeUnknownId: null,
							nextThinkInSec: 3600,
							...((shape.required as string[]).includes("targetResearchId")
								? { targetResearchId: null }
								: {}),
							...state.think,
						}
					: candidate
						? {
								decision: state.gate,
								selectedId: state.omitSelection ? null : candidate.id,
								purpose:
									state.gatePurpose ?? (candidate.report ? "report" : "share"),
								utterance: "任意の話題",
								reason: "確認",
								dropIds: [],
							}
						: state.stage(r.schemaName);
			return { value: r.schema.parse(value), usd: 0 };
		},
		async webSearch() {
			throw Error("no external calls");
		},
	};
	const runtime = createPersonRuntime({
		store,
		sandbox,
		luna,
		config: defaultPersonConfig(root),
		now: () => state.clock,
		emit: (e) => {
			events.push(e);
			state.emit(e);
		},
	});
	const user = (text: string) =>
		store.appendChat({ role: "user", text, at: state.clock, refs: [] });
	const step = () => runtime.drive.step(signal());
	const say = (text: string) =>
		runtime.executive.handleUserTurn(text, signal());
	return {
		root,
		store,
		sandbox,
		runtime,
		calls,
		inputs,
		fields,
		state,
		user,
		step,
		say,
		events,
	};
}

test("fresh refuses an unowned or linked directory and archives only Person state", () => {
	const outside = dir();
	const other = join(outside, "other");
	writeFileSync(other, "keep");
	expect(() => resetPersonData(outside)).toThrow("fresh_unowned");
	const owned = dir();
	const store = createPersonStore(owned);
	store.addMemory({ origin: "user", text: "before" });
	writeFileSync(join(owned, "unrelated"), "keep");
	symlinkSync(owned, join(outside, "link"));
	expect(() => resetPersonData(join(outside, "link"))).toThrow("fresh_symlink");
	const backup = resetPersonData(owned)!;
	expect(readFileSync(other, "utf8")).toBe("keep");
	expect(readFileSync(join(owned, "unrelated"), "utf8")).toBe("keep");
	expect(readFileSync(join(backup, "memory.jsonl"), "utf8")).toContain(
		"before",
	);
	expect(createPersonStore(owned).listMemories()).toEqual([]);
});

test("generated code can read its own work but cannot read an external fixture or auto-load .env", async () => {
	const { root, sandbox } = setup();
	writeFileSync(join(root, "outside"), "fake-value");
	sandbox.write(".env", "TEST_ONLY=forbidden");
	sandbox.write("inside", "permitted");
	sandbox.write(
		"test.ts",
		'console.log(await Bun.file("inside").text(),process.env.TEST_ONLY??"clean",await Bun.file("../outside").text().catch(()=>"denied"))',
	);
	const out = await sandbox.run("test.ts", signal());
	expect(out.exitCode).toBe(0);
	expect(out.stdout.trim()).toBe("permitted clean denied");
	symlinkSync(join(root, "absent"), join(sandbox.dir, "dangling"));
	expect(() => sandbox.write("dangling", "no")).toThrow();
	expect(existsSync(join(root, "absent"))).toBe(false);
});

test("reservation before network, unknown prices, concurrency and missing usage survive restart", async () => {
	const { root, store } = setup();
	let sent = 0;
	let release = () => {};
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const client = {
		responses: {
			create: async () => {
				sent++;
				await pending;
				return { model: "gpt-6-luna", output: [] };
			},
		},
	} as unknown as OpenAI;
	const request = (maxUsd: number, model = "gpt-6-luna", data = store) =>
		createLunaClient({
			store: data,
			client,
			model,
			maxUsd,
			today: () => "",
		}).webSearch("probe", signal());
	await expect(request(0.00001)).rejects.toThrow("budget");
	await expect(request(1, "no-price")).rejects.toThrow();
	expect(sent).toBe(0);
	const first = request(1);
	await expect(request(1)).rejects.toThrow("budget");
	release();
	await expect(first).rejects.toThrow("missing_usage");
	const restored = createPersonStore(root);
	expect(restored.spentUsd()).toBeGreaterThan(0);
	await expect(request(1, undefined, restored)).rejects.toThrow("budget");
	expect(sent).toBe(1);
});

test("withdrawal by ID protects legacy echoes, Wiki, plan, proposals, generated confirmation and restart", async () => {
	const { root, store, user, state, say, inputs, events } = setup();
	const value = "白い風鈴";
	const original = user("合言葉は「" + value + "」");
	const mem = store.addMemory({
		text: "合言葉は" + value,
		origin: "user",
		refs: [original.id],
	});
	store.appendChat({
		role: "assistant",
		text: value + "だね",
		at: 2,
		refs: [],
	});
	user("もう一度教えて");
	store.appendChat({
		role: "assistant",
		text: "「" + value + "」です",
		at: 3,
		refs: [],
	});
	user("別の記録は猫の名前");
	store.addMemory({ text: "猫の名前は小雪", origin: "user" });
	store.seedInterest(value, "気になる");
	store.addUnknown({ topic: "候補", question: value, why: "確認" });
	store.proposeDevelopment({ title: "提案", goal: value, plan: "試す" });
	store.writeWiki({
		title: "記録",
		id: "private",
		summary: "別の見出し",
		body: value,
	});
	store.saveResearch([
		{ id: "stale", goal: value },
		{ id: "safe", userTurnId: "another", goal: "料金表" },
	]);
	store.enqueueAsk({ ...note, text: value });
	state.review = { targetQuote: "合言葉" };
	state.tools = async () =>
		call("forget", { query: mem.id, requestQuote: "合言葉を忘れて" });
	const res = await say("合言葉を忘れて");
	expect(res.reply).not.toContain(value);
	expect(state.reviews).toHaveLength(1);
	expect(state.reviews[0]).not.toContain(value);
	expect(state.reviews[0]).not.toContain(mem.id);
	expect(inputs).toHaveLength(1);
	expect(
		JSON.stringify(events.filter((e) => e.type === "executive_tool")),
	).not.toContain(mem.id);
	const cold = setup(root);
	await cold.say("何を覚えてる？");
	await cold.step();
	expect(JSON.stringify(cold.inputs)).not.toContain(value);
	expect(cold.inputs.join("")).toContain("小雪");
	expect(cold.store.readWiki("private")).toBeNull();
	expect(cold.store.research().map((t) => t.id)).toEqual(["safe"]);
	expect(cold.store.listAsks()[0]?.text).toBe("");
	cold.user("改めて「" + value + "」を選ぶ");
	expect(cold.store.recentChat().at(-1)?.text).toContain(value);
});

test("chat-only withdrawal resets tool history and continues the other request without replay", async () => {
	const { store, user, state, inputs, say } = setup();
	user("記号はXJ-12345");
	state.review = { targetQuote: "記号", remaining: "2+2は？" };
	let n = 0;
	state.tools = async () =>
		n++ === 0
			? call("forget", {
					query: "XJ-12345",
					requestQuote: "記号を忘れて",
					remaining: "2+2は？",
				})
			: done("4");
	expect((await say("記号を忘れて。2+2は？")).reply).toBe("4");
	expect(inputs[1]).toContain("2+2");
	expect(inputs[1]).not.toContain("XJ-12345");
	expect(JSON.stringify(store.recentChat())).not.toContain("XJ-12345");
	state.review = { targetQuote: "別の記録" };
	state.tools = async () =>
		call("forget", {
			query: "missing-value",
			requestQuote: "別の記録も忘れて",
		});
	expect((await say("別の記録も忘れて")).reply).toContain("特定できません");
});

test("manual and timed quiet survive returning in either order, explicit release preserves pause", async () => {
	for (const first of [true, false]) {
		const { runtime, state, root } = setup();
		if (first) runtime.setQuiet(20);
		let i = 0;
		state.tools = async () =>
			i++ === 0
				? call("set_quiet", { minutes: 30, untilReturn: true })
				: done();
		await runtime.submitUserMessage("離席");
		if (!first) runtime.setQuiet(20);
		expect(runtime.status().quietUntil).toBe(state.clock + 1800000);
		await runtime.submitUserMessage("戻ったよ");
		expect(runtime.status().quietUntil).toBe(state.clock + 1200000);
		i = 0;
		state.tools = async () =>
			i++ === 0 ? call("set_quiet", { minutes: 40 }) : done();
		await runtime.submitUserMessage("会話でも静音");
		expect(setup(root).runtime.status().quietUntil).toBe(state.clock + 2400000);
		runtime.pause();
		runtime.setQuiet(0);
		expect(runtime.status().quietUntil).toBeNull();
		expect(runtime.status().paused).toBeTrue();
		await runtime.stop();
	}
});

test("an explicit completion report alone bypasses unanswered backoff and is delivered exactly once", async () => {
	const { store, user, state, runtime, root, calls, inputs } = setup();
	const u = user("終わったら知らせて");
	accept(store, u, { quote: u.text, goal: "料金比較", notify: "completion" });
	const a = settle(
		store,
		store.research()[0]!,
		[],
		state.clock,
		undefined,
		result,
	)!;
	const extra = store.enqueueAsk(note).ask!;
	const evaluate = (extraState = {}) =>
		runtime.executive.evaluateAsks(
			store.draftAsks(),
			{ ...gate, unansweredProactive: 2, ...extraState },
			signal(),
		);
	for (const block of [
		{ userTyping: true },
		{ foregroundBusy: true },
		{ quietUntil: state.clock + 1 },
		{ lastAgentSpokeAt: state.clock - 20000 },
	])
		expect((await evaluate(block)).status).toBe("held");
	expect(calls).toEqual([]);
	expect(await evaluate()).toMatchObject({
		status: "spoken",
		id: a.id,
		utterance: a.text,
	});
	expect(inputs[0]).not.toContain(extra.id);
	for (let i = 0; i < 2; i++)
		store.appendChat({
			role: "proactive",
			text: "雑談" + i,
			at: 1 + i,
			refs: [],
		});
	const fresh = setup(root);
	fresh.runtime.setQuiet(1);
	fresh.runtime.start();
	try {
		await Bun.sleep(40);
		expect(fresh.events.filter((e) => e.type === "ask_spoken")).toHaveLength(0);
		fresh.runtime.setQuiet(0);
		for (
			let i = 0;
			i < 60 && !fresh.store.recentChat().some((c) => c.report);
			i++
		)
			await Bun.sleep(5);
		expect(fresh.store.recentChat().filter((c) => c.report)).toHaveLength(1);
		expect(fresh.runtime.status().unansweredProactive).toBe(2);
	} finally {
		await fresh.runtime.stop();
	}
	expect(setup(root).store.draftAsks()).toEqual([]);
});

test("only due promises can pass a reply question, never a protected or uncertain turn", async () => {
	for (const notify of [
		"completion",
		"scheduled",
		"asked",
		"return",
	] as const) {
		const { store, user, state, runtime, calls, inputs } = setup();
		const u = user("代金を調べて時間になったら知らせて");
		const deadline = state.clock + 60000;
		accept(store, u, {
			quote: u.text,
			goal: "料金比較",
			...(notify === "scheduled" ? {} : { notify }),
			notifyAt: new Date(deadline).toISOString(),
		});
		const answer = store.appendChat({
			role: "assistant",
			replyTo: u.id,
			text: "届け先はどちら？",
			at: state.clock,
			refs: [],
		});
		const report = settle(
			store,
			store.research()[0]!,
			[],
			state.clock,
			undefined,
			result,
		)!;
		const extra = store.enqueueAsk(note).ask!;
		const check = () =>
			runtime.executive.evaluateAsks(
				store.draftAsks(),
				{ ...gate, unansweredProactive: 2 },
				signal(),
			);
		const question = {
			mode: "question",
			sourceId: answer.id,
			until: "届け先",
		} as const;
		store.setConversation({ wait: question });
		expect((await check()).status).toBe("held");
		state.clock = deadline;
		for (const mode of ["partner", "listen", "unconfirmed"] as const) {
			store.setConversation({ wait: { mode, sourceId: u.id, until: "合図" } });
			expect((await check()).status).toBe("held");
		}
		expect(calls).toEqual([]);
		store.setConversation({ wait: question });
		if (notify === "asked" || notify === "return") {
			expect((await check()).status).toBe("held");
			expect(calls).toEqual([]);
		} else {
			expect(await check()).toMatchObject({
				status: "spoken",
				id: report.id,
				utterance: report.text,
			});
			expect(inputs[0]).not.toContain(extra.id);
		}
		await runtime.stop();
	}
});

test("on-request and return reports remain pending, cancellation cannot leak an old result", async () => {
	for (const notify of ["asked", "return"]) {
		const { store, user, state, runtime, say, calls } = setup();
		const u = user("後で教えて");
		accept(store, u, { quote: u.text, goal: "確認", notify });
		const a = settle(
			store,
			store.research()[0]!,
			[],
			state.clock,
			undefined,
			result,
		)!;
		await runtime.executive.evaluateAsks([a], gate, signal());
		expect(calls).toEqual([]);
		if (notify === "return") {
			state.tools = async () =>
				done(JSON.stringify({ reportId: null, reply: "了解", returned: true }));
			await say("戻ったよ");
			expect(
				await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()),
			).toMatchObject({ status: "spoken", id: a.id });
		}
		const stop = user("中止");
		accept(store, stop, {
			goal: "確認",
			quote: stop.text,
			cancel: true,
			resumeId: a.request!.id,
		});
		expect(store.draftAsks()).toEqual([]);
	}
});

test("only the first Think assesses the turn; partner wait survives rest and a side topic, then clears on delegation", async () => {
	const { user, store, state, step, calls, fields, inputs, runtime } = setup();
	const source = user("交互に書こう");
	const wait = {
		mode: "partner" as const,
		until: "次の一行",
		sourceId: source.id,
	};
	state.think = { nextAction: "ask", speech, wait };
	await step();
	expect(store.conversation().wait).toEqual(wait);
	expect(store.draftAsks()).toEqual([]);
	expect(fields[0]).toContain("wait");
	state.think = { nextAction: "ask", speech };
	state.clock += 86400000;
	await step();
	expect(fields[1]).not.toContain("wait");
	expect(store.draftAsks()).toEqual([]);
	user("ちょっと別の話");
	state.think = { nextAction: "rest", wait };
	await step();
	expect(inputs.at(-1)).toContain("priorWait");
	expect(store.conversation().wait).toEqual(wait);
	const resumed = user("続きを任せる");
	state.think = {
		nextAction: "ask",
		speech,
		wait: null,
		speakAfterSec: 6,
		workSourceId: resumed.id,
	};
	await step();
	expect(store.conversation().wait).toBeUndefined();
	expect(calls.filter((c) => c === "think_decision")).toHaveLength(4);
	expect(calls).not.toContain("ask_draft_output");
	const drafts = store.draftAsks();
	expect(drafts).toHaveLength(1);
	expect(
		(await runtime.executive.evaluateAsks(drafts, gate, signal())).status,
	).not.toBe("spoken");
	state.clock += 6000;
	expect(
		await runtime.executive.evaluateAsks(drafts, gate, signal()),
	).toMatchObject({ status: "spoken", utterance: speech.text });
	expect(calls).not.toContain("ask_gate");
	await runtime.stop();
});

test("record-only investigations skip Ask, explicit consideration invokes it, and both reuse the finding", async () => {
	for (const [listening, sharing] of [
		[true, "record"],
		[false, "record"],
		[false, "consider"],
	] as const) {
		const { store, user, state, step, calls, say, inputs, runtime, sandbox } =
			setup();
		if (listening) {
			const u = user("今日は聞くだけで");
			state.think = {
				wait: { mode: "listen", sourceId: u.id, until: "次の相談" },
			};
		}
		state.think = {
			...state.think,
			nextAction: "knowledge",
			initiative: "self",
			goal: "庭の木の本数",
			targetInterestId: store.spawnInterest({
				topic: "庭の木",
				why: "自分の観察",
				derivedFrom: null,
			}).node.id,
		};
		const path = "data.csv";
		sandbox.write(path, "木,本数\n杉,3");
		let n = 0;
		state.tools = async (r) =>
			r.layer === "knowledge" && n++ === 0
				? call("sandbox_read", { path })
				: done("3本");
		state.stage = (name) =>
			name === "ask_draft_output"
				? { drafts: [], reason: "記録に留める", devProposal: null }
				: name === "knowledge_editorial"
					? {
							advanced: true,
							reflection: "杉3本",
							decision: "new_note",
							reason: "記録",
							targetWikiId: null,
							newTopicId: "cedar",
							newTitle: "庭の木",
							relatedWikiIds: [],
							whatToInclude: [],
							whatToOmit: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
							dismissedUnknowns: [],
						}
					: {
							title: "庭の木",
							summary: "杉3本",
							body: "庭の木は杉3本、樹齢は未計測",
							tags: [],
							origins: ["sandbox"],
							refs: [],
							openQuestions: [],
							append: false,
							...(listening
								? {}
								: {
										sharing,
										share: sharing === "consider" ? "検討前の文" : null,
									}),
						};
		await step();
		expect(calls.filter((c) => c === "ask_draft_output")).toHaveLength(
			sharing === "consider" ? 1 : 0,
		);
		expect(calls).toContain("knowledge_note_draft");
		expect(state.noteFields.includes("sharing")).toBe(!listening);
		expect(store.draftAsks()).toEqual([]);
		expect(store.readWiki("cedar")?.body).toContain("未計測");
		await say("庭の木の本数");
		expect(inputs.at(-1)).toContain("杉3本");
		expect(calls.filter((c) => c === "executive")).toHaveLength(1);
		sandbox.write(path, "木,本数\n杉,7");
		expect(store.readWiki("cedar")).toBeNull();
		expect(sandbox.read(path)).toContain("杉,7");
		expect(sandbox.read(path)).toContain("杉,7");
		expect(sandbox.fileReads).toBe(2);
		expect(sandbox.read(path, true)).toContain("杉,7");
		expect(sandbox.fileReads).toBe(3);
		await runtime.stop();
	}
});

test("no Gate retry of an unchanged held optional draft, new turn immediately restores opportunity", async () => {
	const { store, user, state, calls, runtime } = setup();
	const a = store.enqueueAsk(note).ask!;
	state.gate = "hold";
	const held = await runtime.executive.evaluateAsks([a], gate, signal());
	expect(held.status).toBe("held");
	store.incrementAskHold(a.id, "not now", state.clock);
	for (let i = 0; i < 3; i++)
		await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal());
	expect(calls).toEqual(["ask_gate"]);
	user("庭の話");
	expect(store.draftAsks()).toEqual([]);
	expect(store.enqueueAsk(note).created).toBeTrue();
	state.gate = "speak";
	expect(
		(await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()))
			.status,
	).toBe("spoken");
});

test("forget during an investigation prevents re-checkpointing a withdrawn goal", async () => {
	const { store, state, step, root, runtime } = setup();
	const m = store.addMemory({ origin: "user", text: "CODE-9999" });
	state.think = { nextAction: "knowledge", goal: m.text };
	state.tools = async () => call("memory_search", { query: m.text });
	state.emit = (e) => {
		if (e.type === "drive_tool" && e.name === "memory_search")
			store.forgetMemories(m.id);
	};
	expect((await step()).aborted).toBeTrue();
	expect(createPersonStore(root).researchForPrompt()).toEqual([]);
	expect(runtime.status().drive.recentActions).toEqual([]);
	expect(runtime.status().drive.lastThought).toBeNull();
});

test("only pending files wake a sleeping Drive after two stable observations, without an extra polling inference", async () => {
	const { store, user, state, calls, runtime, sandbox } = setup();
	const u = user("表を置いたら調べて");
	accept(store, u, {
		quote: u.text,
		goal: "比較",
		notify: "completion",
		files: ["a.csv"],
	});
	const task = store.research()[0]!;
	runtime.start();
	try {
		await Bun.sleep(70);
		expect(calls.filter((c) => c === "think_decision")).toHaveLength(1);
		expect(runtime.status().drive.nextThinkAt).toBe(state.clock + 3600000);
		sandbox.write("a.csv", "1");
		await Bun.sleep(1100);
		expect(calls.filter((c) => c === "think_decision")).toHaveLength(1);
		sandbox.write("a.csv", "12");
		state.clock += 1100;
		await Bun.sleep(1050);
		expect(store.research()[0]?.files).toEqual(["a.csv"]);
		state.think = { targetResearchId: null };
		state.clock += 1100;
		await Bun.sleep(1100);
		expect(calls.filter((c) => c === "think_decision")).toHaveLength(2);
		expect(store.research()[0]?.id).toBe(task.id);
		expect(store.research()[0]?.files).toBeUndefined();
	} finally {
		await runtime.stop();
	}
});

test("timed report cannot slip into an early foreground reply or be delivered from stale evidence", async () => {
	const { store, state, sandbox, user, say, inputs, calls, runtime } = setup();
	const u = user("あとで知らせて");
	const deadline = state.clock + 60000;
	accept(store, u, {
		goal: "料金",
		quote: u.text,
		notify: "completion",
		notifyAt: new Date(deadline).toISOString(),
	});
	sandbox.write("data.txt", "3000");
	const source = "file:" + sandbox.version("data.txt") + ":data.txt";
	const a = settle(
		store,
		store.research()[0]!,
		[
			{
				tool: "sandbox_read",
				snippet: "3000",
				summary: "表",
				localRefs: [source],
			},
		],
		state.clock,
		undefined,
		result,
	)!;
	expect(
		await runtime.executive.evaluateAsks([a], gate, signal()),
	).toMatchObject({ status: "held", codeGate: true });
	expect(calls).toEqual([]);
	await say("おはよう");
	expect(inputs[0]).not.toContain(result.summary);
	expect(inputs[0]).toContain(a.request!.id);
	state.clock = deadline;
	expect(
		await runtime.executive.evaluateAsks([a], gate, signal()),
	).toMatchObject({ status: "spoken", id: a.id });
	sandbox.write("data.txt", "4000");
	expect(store.draftAsks()).toHaveLength(0);
	expect(store.research()[0]).toMatchObject({
		id: a.request!.id,
		notify: "completion",
		notifyAt: deadline,
	});
});

test("forgetting one fact does not withdraw a second memory from a mixed source", () => {
	const { store, user, root } = setup();
	const u = user("合言葉は「星の砂」、猫の名前は「さくら」");
	const first = store.addMemory({
		text: "合言葉は星の砂",
		refs: [u.id],
		origin: "user",
	});
	const second = store.addMemory({
		text: "猫の名前はさくら",
		refs: [u.id],
		origin: "user",
	});
	store.appendChat({ role: "assistant", at: 1, text: "星の砂だね", refs: [] });
	expect(store.forgetMemories(first.id)).toBe(1);
	const next = createPersonStore(root);
	expect(next.recentChat()).toEqual([]);
	expect(next.userMemories()).toEqual([second]);
});

test("review: withdrawal follows versioned and unversioned references through notes, memories and replies", () => {
	const { store, root } = setup();
	const m = store.addMemory({ origin: "user", text: "合言葉は夏の空" });
	const a = store.writeWiki({
		id: "first",
		title: "一次",
		body: "翻訳",
		refs: [m.id],
	});
	store.writeWiki({
		id: "second",
		title: "二次",
		body: "解説",
		refs: ["wiki:first@" + a.revision],
	});
	const derived = store.addMemory({
		origin: "self_thought",
		text: "別表現の記録",
		refs: ["wiki:second"],
	});
	store.appendChat({
		role: "assistant",
		text: "さらに別表現",
		refs: [derived.id],
		at: 1,
	});
	store.forgetMemories(m.id);
	const next = createPersonStore(root);
	expect(next.readWiki("second")).toBeNull();
	expect(next.listMemories()).toEqual([]);
	expect(next.recentChat()).toEqual([]);
	next.writeWiki({ id: "first", title: "書き直し", body: "無関係の内容" });
	expect(next.readWiki("first")?.body).toBe("無関係の内容");
	expect(next.readWiki("second")).toBeNull();
});

test("review: retrying an obsolete withdrawal ID cannot erase newly given data or unrelated fragments", () => {
	const { store, user, root } = setup();
	const m = store.addMemory({ origin: "user", text: "夏の空" });
	store.forgetMemories(m.id);
	const u = user("改めて夏の空");
	const newer = store.addMemory({ origin: "user", text: m.text, refs: [u.id] });
	const next = createPersonStore(root);
	expect(next.forgetMemories(m.id)).toBe(0);
	expect(next.forgetMemories("不存在", undefined, ["夏の空"])).toBe(0);
	expect(next.userMemories()).toEqual([newer]);
});

test("review: the continuation cannot reintroduce a value removed by ID", async () => {
	const { store, user, say, state, inputs } = setup();
	const u = user("合言葉は「雨の音」");
	const m = store.addMemory({
		origin: "user",
		text: "合言葉は雨の音",
		refs: [u.id],
	});
	state.review = { targetQuote: "合言葉", remaining: "雨の音を説明して" };
	state.tools = async () =>
		inputs.length === 1
			? call("forget", {
					query: m.id,
					requestQuote: "合言葉を忘れて",
					remaining: "雨の音を説明して",
				})
			: done("漏洩");
	const response = await say("合言葉を忘れて。雨の音を説明して");
	expect(store.isSuppressed(m.id)).toBeTrue();
	expect(inputs).toHaveLength(1);
	expect(response.reply).not.toContain("漏洩");
});

test("review: return before a scheduled report is recorded without disclosing the result early", async () => {
	const { store, user, state, say, inputs, runtime, root } = setup();
	const u = user("戻っていて時刻になったら教えて");
	const deadline = state.clock + 60000;
	accept(store, u, {
		goal: "料金",
		quote: u.text,
		notify: "return",
		notifyAt: new Date(deadline).toISOString(),
	});
	const a = settle(
		store,
		store.research()[0]!,
		[],
		state.clock,
		undefined,
		result,
	)!;
	state.tools = async (r) =>
		r.replySchema
			? done(JSON.stringify({ returned: true, reply: "おかえり" }))
			: done();
	expect((await say("戻ったよ")).reply).not.toContain(result.summary);
	expect(inputs[0]).not.toContain(result.summary);
	expect(createPersonStore(root).draftAsks()[0]?.request?.returned).toBeTrue();
	expect(
		(await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()))
			.status,
	).toBe("held");
	state.clock = deadline;
	expect(
		await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()),
	).toMatchObject({ status: "spoken", id: a.id });
});

test("review: repeated registration is idempotent and revision may settle against the same finding", () => {
	const { store, user, state } = setup();
	const u = user("時刻になったら知らせて");
	const request = {
		goal: "料金",
		quote: u.text,
		notify: "completion",
		notifyAt: new Date(state.clock + 60000).toISOString(),
	};
	accept(store, u, request);
	accept(store, u, request);
	expect(store.research()).toHaveLength(1);
	const w = store.writeWiki({ id: "rates", title: "料金表", body: "3千円" });
	const finding = {
		id: w.id,
		title: w.title,
		summary: w.summary,
		revision: w.revision!,
		change: "比較",
		refs: [],
	};
	const first = settle(
		store,
		store.research()[0]!,
		[],
		state.clock,
		finding,
		result,
	)!;
	const update = user("税込みで調べ直して");
	accept(store, update, {
		resumeId: first.request!.id,
		revise: true,
		quote: update.text,
		goal: "税込み料金",
	});
	settle(store, store.research()[0]!, [], state.clock, finding, {
		...result,
		summary: "税込み3,300円",
	});
	expect(store.draftAsks()).toHaveLength(1);
	expect(store.draftAsks()[0]).toMatchObject({
		notBefore: state.clock + 60000,
		request: { goal: "税込み料金" },
	});
	expect(store.draftAsks()[0]!.text).toContain("3,300円");
});

test("review: a withdrawn finding invalidates a paraphrased report but retains its assignment", () => {
	const { store, user, state, root } = setup();
	const u = user("調査お願いします");
	accept(store, u, { goal: "料金", quote: u.text, notify: "asked" });
	const w = store.writeWiki({
		id: "rates",
		title: "料金表",
		summary: "比較",
		body: "根拠の印",
	});
	const finding = {
		id: w.id,
		title: w.title,
		summary: w.summary,
		revision: w.revision!,
		change: "比較",
		refs: [],
	};
	const a = settle(
		store,
		store.research()[0]!,
		[],
		state.clock,
		finding,
		result,
	)!;
	store.forgetMemories("根拠の印");
	const next = createPersonStore(root);
	expect(next.draftAsks()).toEqual([]);
	expect(next.research()[0]).toMatchObject({
		id: a.request!.id,
		goal: "料金",
		notify: "asked",
	});
});

test("a later Think respects the same speech delay after rest and restart, then a new message resets it", async () => {
	const { state, user, step, root, runtime } = setup();
	user("もう少ししてから");
	state.think = { nextAction: "rest", speakAfterSec: 90 };
	await step();
	await runtime.stop();
	const next = setup(root);
	next.state.clock += 6000;
	next.state.think = {
		nextAction: "ask",
		speech,
		workSourceId: next.store.latestUserId(),
	};
	await next.step();
	const drafts = next.store.draftAsks();
	expect(drafts[0]?.notBefore).toBe(state.clock + 90000);
	expect(
		(await next.runtime.executive.evaluateAsks(drafts, gate, signal())).status,
	).toBe("held");
	expect(next.calls).not.toContain("ask_gate");
	next.state.think.workSourceId = next.user("今どうぞ").id;
	await next.step();
	expect(next.store.draftAsks()).toHaveLength(1);
	expect(next.store.draftAsks()[0]?.notBefore).toBeUndefined();
	expect(
		(
			await next.runtime.executive.evaluateAsks(
				next.store.draftAsks(),
				gate,
				signal(),
			)
		).status,
	).toBe("spoken");
	await next.runtime.stop();
});

test("invalid Gate output is a model hold, not a free retry on each tick", async () => {
	const { store, runtime, state, calls } = setup();
	const a = store.enqueueAsk(note).ask!;
	state.gatePurpose = "permission";
	runtime.start();
	try {
		for (let i = 0; i < 60 && !store.listAsks()[0]?.holds; i++)
			await Bun.sleep(5);
		expect(store.listAsks()[0]).toMatchObject({
			id: a.id,
			holds: 1,
			status: "draft",
			decisionReason: "invalid_speech_purpose",
		});
		expect(store.draftAsks()).toEqual([]);
		expect(calls.filter((c) => c === "ask_gate")).toHaveLength(1);
		expect(store.recentChat()).toEqual([]);
	} finally {
		await runtime.stop();
	}
});

test("all due assignments are selectable without previewing an unconfirmed result", async () => {
	const { store, user, state, say, inputs } = setup();
	const reports: AskDraft[] = [];
	for (let i = 0; i < 4; i++) {
		const u = user("後で私が聞いたら答えて" + i);
		accept(store, u, { goal: "課題" + i, quote: u.text, notify: "asked" });
		reports.push(
			settle(store, store.research()[0]!, [], state.clock, undefined, {
				...result,
				summary: "未送信の結果" + i,
			})!,
		);
	}
	state.tools = async () =>
		done(JSON.stringify({ reply: "", reportId: reports[3]!.id }));
	expect((await say("4件目を教えて")).reply).toBe(reports[3]!.text);
	expect(inputs[0]).toContain(reports[3]!.id);
	expect(inputs[0]).not.toContain("未送信の結果");
	expect(store.draftAsks().map((a) => a.id)).toEqual(
		reports.slice(0, 3).map((a) => a.id),
	);
});

test("return confirmation cannot release a new assignment waiting for the next return", async () => {
	const { store, user, state, say } = setup();
	const first = user("帰ってきたら教えて");
	accept(store, first, {
		goal: "過去の課題",
		quote: first.text,
		notify: "return",
	});
	const text = "ただいま。次に帰ってきたら別件も教えて";
	let n = 0;
	state.tools = async () =>
		n++ === 0
			? call("request_research", {
					goal: "次の課題",
					quote: text,
					notify: "return",
				})
			: done(JSON.stringify({ returned: true, reply: "了解" }));
	await say(text);
	expect(store.research()).toHaveLength(2);
	expect(store.research()[0]?.returned).toBeTrue();
	expect(store.research()[1]?.returned).toBeUndefined();
});

test("the scheduled time can be removed explicitly and invalid legacy snippets cannot resume a plan", () => {
	const { store, user, state } = setup();
	const u = user("あとで比較");
	accept(store, u, {
		goal: "比較",
		quote: u.text,
		notifyAt: new Date(state.clock + 60000).toISOString(),
		files: ["a.csv"],
	});
	const prior = store.research()[0]!;
	const revised = user("時刻の制限は外して");
	accept(store, revised, {
		goal: "比較",
		quote: revised.text,
		resumeId: prior.id,
		revise: true,
		notifyAt: null,
	});
	const active = store.research()[0]!;
	expect(active.notifyAt).toBeUndefined();
	expect(active.files).toEqual(prior.files);
	store.saveResearch([
		{
			...active,
			evidence: [
				{ tool: "sandbox_read", summary: "旧資料", snippet: "未検証" },
			],
			next: "古い予定",
		},
	]);
	expect(store.researchForPrompt()[0]?.evidence).toEqual([]);
	expect(store.research()[0]?.next).toBeUndefined();
});

test("a changed file invalidates derived findings and their report, including after restart", () => {
	const { root, store, user, sandbox, state } = setup();
	const u = user("料金を比較して");
	accept(store, u, { quote: u.text, goal: "合計", notify: "completion" });
	sandbox.write("items.csv", "3");
	const version = sandbox.version("items.csv")!;
	const source = store.writeWiki({
		id: "read",
		title: "表",
		body: "3",
		refs: ["file:" + version + ":items.csv"],
	});
	const derived = store.writeWiki({
		id: "sum",
		title: "合計",
		body: "3,000円",
		refs: ["wiki:read@" + source.revision],
	});
	const finding = {
		id: derived.id,
		title: derived.title,
		summary: derived.summary,
		revision: derived.revision!,
		change: "集計",
		refs: [],
	};
	const a = settle(
		store,
		store.research()[0]!,
		[],
		state.clock,
		finding,
		result,
	)!;
	expect(store.draftAsks()).toHaveLength(1);
	expect(store.readWiki("sum")).not.toBeNull();
	sandbox.write("items.csv", "30");
	expect(
		store.setAskStatus(a.id, "sending", undefined, state.clock),
	).toBeNull();
	expect(store.readWiki("sum")).toBeNull();
	const cold = createPersonStore(root);
	expect(cold.draftAsks()).toEqual([]);
	expect(cold.research()[0]?.id).toBe(a.request!.id);
	expect(cold.listWiki()).toEqual([]);
});

test("Gate failures retain the draft, signal a retry delay and keep the exception text private", async () => {
	const { runtime, state, store, events } = setup();
	const a = store.enqueueAsk(note).ask!;
	state.gate = "invalid";
	runtime.start();
	try {
		for (
			let i = 0;
			i < 60 && !events.some((e) => e.type === "drive_error");
			i++
		)
			await Bun.sleep(5);
		const failure = events.find((e) => e.type === "drive_error");
		expect(failure).toMatchObject({ backoffMs: 5000 });
		expect(failure?.message).not.toContain("invalid");
		expect(store.draftAsks().map((x) => x.id)).toEqual([a.id]);
	} finally {
		await runtime.stop();
	}
});

test("long generated stdout and stderr are drained with a bounded prefix", async () => {
	const { sandbox } = setup();
	sandbox.write(
		"out.ts",
		'console.log("甲".repeat(50000));console.error("乙".repeat(50000));',
	);
	const out = await sandbox.run("out.ts", signal());
	expect(out.exitCode).toBe(0);
	for (const [output, ch] of [
		[out.stdout, "甲"],
		[out.stderr, "乙"],
	] as const) {
		expect(output.startsWith(ch.repeat(8192))).toBeTrue();
		expect(output).toContain("truncated 41809 chars");
		expect(output.length).toBeLessThan(8300);
	}
});

test("the Gate cannot guess which of two reports to announce from a missing selector", async () => {
	const { store, runtime, state, user } = setup();
	for (const goal of ["運賃", "宿泊費"]) {
		const u = user(goal + "が分かり次第教えて");
		accept(store, u, { goal, quote: u.text, notify: "completion" });
		settle(store, store.research()[0]!, [], state.clock, undefined, result);
	}
	state.omitSelection = true;
	expect(
		await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()),
	).toMatchObject({
		status: "held",
		reason: "invalid_candidate",
		droppedIds: [],
	});
	expect(store.draftAsks()).toHaveLength(2);
	state.omitSelection = false;
	expect(
		(await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()))
			.status,
	).toBe("spoken");
});

test("only the current delivered question owns the next reply, including at the end of a long answer", async () => {
	const {
		say,
		user,
		store,
		state,
		step,
		fields,
		inputs,
		calls,
		events,
		runtime,
	} = setup();
	const ending = "写真はどこで撮ったの？";
	state.tools = async () =>
		done("あ".repeat(128) + "📷" + "い".repeat(340) + ending);
	await say("雨の写真を撮ったよ");
	expect(calls).toEqual(["executive"]);
	const answer = store.recentChat(1)[0]!;
	state.think = {
		nextAction: "ask",
		workSourceId: answer.replyTo,
		speech: { ...speech, refs: [answer.id] },
		wait: { mode: "question", sourceId: answer.id, until: "撮影場所の返事" },
	};
	await step();
	const excerpt = JSON.parse(inputs.at(-1)!).recentChat.at(-1).text;
	expect(excerpt.length).toBeLessThanOrEqual(260);
	expect(excerpt).toStartWith("あ");
	expect(excerpt).toEndWith(ending);
	expect(excerpt).not.toMatch(/[\ud800-\udfff]/);
	expect(store.conversation().wait?.sourceId).toBe(answer.id);
	expect(events.find((e) => e.type === "drive_stage" && e.turn)).toMatchObject({
		turn: { wait: "question", sourceValid: true },
	});
	state.clock += 86400000;
	state.think = {};
	await step();
	expect(fields[1]).not.toContain("wait");
	expect(store.draftAsks()).toEqual([]);
	expect(store.conversation().wait?.mode).toBe("question");

	state.tools = async (r) => {
		expect(r.replySchema).toBeUndefined();
		expect(JSON.stringify(r.input)).not.toContain("waitingFor");
		return done("お店の窓に映る光だったんだね。");
	};
	await say("パン屋のガラスに映った街灯だよ");
	const refs = [store.latestUserId()!];
	state.think = { wait: null, speech: { ...speech, refs }, waitForInput: true };
	expect((await step()).waitForInput).toBeTrue();
	expect(inputs.at(-1)).not.toContain("priorWait");
	expect(store.conversation().wait).toBeUndefined();
	const drafts = store.draftAsks();
	expect(drafts).toHaveLength(1);
	expect(
		await runtime.executive.evaluateAsks(drafts, gate, signal()),
	).toMatchObject({
		status: "spoken",
		reason: "ready_in_think",
		utterance: speech.text,
	});
	expect(calls).not.toContain("ask_draft_output");
	expect(calls).not.toContain("ask_gate");
	user("話を変えよう");
	expect(store.draftAsks()).toEqual([]);
	await runtime.stop();
});

test("an old question or unknown source holds just this exchange, never becoming a standing agreement", async () => {
	const { say, user, store, state, step, inputs, calls, events, runtime } =
		setup();
	await say("週末に決める");
	const old = store.recentChat(1)[0]!;
	for (const [mode, sourceId] of [
		["question", old.id],
		["partner", "unknown"],
	]) {
		const u = user("別の話");
		state.think = {
			wait: { mode, sourceId, until: "古い選択" },
			speech: { ...speech, refs: [u.id] },
		};
		await step();
		expect(inputs.at(-1)).not.toContain("priorWait");
		expect(store.conversation().wait?.mode).toBe("unconfirmed");
		expect(store.draftAsks()).toEqual([]);
	}
	expect(
		events.filter(
			(e) => e.type === "drive_stage" && e.turn?.sourceValid === false,
		),
	).toHaveLength(2);
	const current = user("続きを任せる");
	state.think = { wait: null, speech: { ...speech, refs: [current.id] } };
	await step();
	expect(store.draftAsks()).toHaveLength(1);
	expect(calls.filter((c) => c === "think_decision")).toHaveLength(3);
	await runtime.stop();
});

test("a small conversational question goes out while independent research is in flight, with no second draft", async () => {
	const before = setup();
	const u = before.user("朝はパンの匂いで満足したよ");
	before.store.appendChat({
		role: "assistant",
		replyTo: u.id,
		text: "朝の散歩の楽しみが増えたね。",
		at: before.state.clock,
		refs: [],
	});
	await before.runtime.stop();
	const { store, runtime, state, events, calls, sandbox } = setup(before.root);
	const interest = store.spawnInterest({
		topic: "杉の本数",
		why: "自分の観察",
		axis: "self",
		derivedFrom: null,
	}).node;
	const sentence = "どんなパンの香りだったんだろう？";
	state.think = {
		nextAction: "knowledge",
		initiative: "self",
		targetInterestId: interest.id,
		goal: "杉の本数",
		speech: {
			kind: "question",
			topic: "パンの香り",
			text: sentence,
			refs: [u.id],
		},
		wait: null,
		nextThinkInSec: 1800,
	};
	sandbox.write("tree.csv", "木,本数\n杉,3");
	const release = Promise.withResolvers<void>();
	let started = false;
	state.tools = async (r) => {
		if (r.layer !== "knowledge" || started) return done("杉3本");
		started = true;
		await release.promise;
		return call("sandbox_read", { path: "tree.csv" });
	};
	state.stage = (name) => {
		if (name === "knowledge_editorial")
			return {
				advanced: true,
				reflection: "杉3本",
				decision: "new_note",
				reason: "記録",
				targetWikiId: null,
				newTopicId: "trees",
				newTitle: "杉の本数",
				relatedWikiIds: [],
				whatToInclude: [],
				whatToOmit: [],
				newUnknowns: [],
				resolvedUnknownIds: [],
				dismissedUnknowns: [],
			};
		if (name === "knowledge_note_draft")
			return {
				title: "杉の本数",
				summary: "杉3本",
				body: "庭に杉が3本ある",
				tags: [],
				origins: ["sandbox"],
				refs: [],
				openQuestions: [],
				append: false,
			};
		throw Error(name);
	};
	const waitUntil = async (f: () => boolean) => {
		for (let i = 0; i < 100 && !f(); i++) await Bun.sleep(3);
		expect(f()).toBeTrue();
	};
	runtime.start();
	try {
		await waitUntil(() => started);
		expect(store.draftAsks()[0]).toMatchObject({
			text: sentence,
			interestId: null,
			whyForUser: "パンの香り",
		});
		expect(events.find((e) => e.type === "ask_created")).toMatchObject({
			earliestAt: state.clock + 25000,
		});
		expect(events.some((e) => e.type === "ask_spoken")).toBeFalse();
		runtime.setUserTyping(true);
		state.clock += 26000;
		await Bun.sleep(5);
		expect(events.some((e) => e.type === "ask_spoken")).toBeFalse();
		runtime.setUserTyping(false);
		await waitUntil(() => events.some((e) => e.type === "ask_spoken"));
		expect(store.recentChat(1)[0]).toMatchObject({
			text: sentence,
			purpose: "question",
		});
		expect(calls).not.toContain("knowledge_note_draft");
		release.resolve();
		await waitUntil(() => events.some((e) => e.type === "drive_scheduled"));
		expect(store.readWiki("trees")?.body).toContain("杉が3本");
		expect(state.noteFields).not.toContain("sharing");
		expect(events.filter((e) => e.type === "ask_created")).toHaveLength(1);
		expect(events.filter((e) => e.type === "ask_spoken")).toHaveLength(1);
		expect(calls.filter((c) => c === "think_decision")).toHaveLength(1);
		expect(calls).not.toContain("ask_draft_output");
		expect(calls).not.toContain("ask_gate");
		expect(calls).not.toContain("optional_work_relevance");
		expect(runtime.status().drive.nextThinkAt).toBe(state.clock + 1800000);
	} finally {
		release.resolve();
		await runtime.stop();
	}
});

test("curiosity continues in quiet, while listening, and for an open conversation with one grounded draft", async () => {
	for (const mode of ["quiet", "listen", "unrelated", "open"] as const) {
		const { state, store, user, step, runtime, calls, root } = setup();
		const interest = store.spawnInterest({
			topic: "釉薬の色",
			why: "自分で選んだ",
			axis: "self",
			derivedFrom: null,
		}).node;
		const u = user("陶器のカップの手触りが好き");
		if (mode === "quiet") runtime.setQuiet(10);
		state.think = {
			nextAction: "curiosity",
			targetInterestId: interest.id,
			goal: "釉薬の色を考える",
			wait:
				mode === "listen"
					? { mode, sourceId: u.id, until: "相談が始まるまで" }
					: null,
			speech: { ...speech, refs: [mode === "unrelated" ? interest.id : u.id] },
		};
		state.stage = () => ({
			interpretation: "色も見てみる",
			spawns: [],
			updates: [],
			knowledgeUnknownTriages: [],
		});
		await step();
		expect(calls).toContain("curiosity_output");
		expect(store.draftAsks()).toHaveLength(mode === "open" ? 1 : 0);
		if (mode === "open") {
			store.incrementAskHold(store.draftAsks()[0]!.id, "保留", state.clock);
			const again = setup(root);
			again.state.think = {
				nextAction: "ask",
				workSourceId: u.id,
				speech: { ...speech, text: "別の質問" },
			};
			await again.step();
			expect(again.store.draftAsks()).toEqual([]);
			expect(again.calls).not.toContain("ask_draft_output");
			await again.runtime.stop();
		}
		await runtime.stop();
	}
});

test("an optional greeting is possible on rest without a fixed start time or an extra model", async () => {
	const { state, store, step, runtime, calls } = setup();
	state.think = {
		waitForInput: true,
		speech: { ...speech, text: "これから朝の街の音を比べてみるよ。" },
	};
	expect((await step()).waitForInput).toBeTrue();
	expect(
		await runtime.executive.evaluateAsks(store.draftAsks(), gate, signal()),
	).toMatchObject({
		status: "spoken",
		reason: "ready_in_think",
	});
	expect(calls).toEqual(["think_decision"]);
	await runtime.stop();
});

for (const timing of ["reading", "chosen", "ordinary"] as const) {
	test(`a simple sentence stays ready through ${timing} delay and unrelated memory appends, then expires`, async () => {
		const { state, store, user, step, runtime, calls } = setup();
		const u = user("川辺で夜景を見たよ");
		const start = state.clock;
		const length = timing === "reading" ? 600 : 50;
		const delay = timing === "chosen" ? 40 : 0;
		const earliest = start + (delay ? 42000 : length === 600 ? 33000 : 25000);
		store.appendChat({
			role: "assistant",
			replyTo: u.id,
			text: "光".repeat(length),
			at: start,
			refs: [],
		});
		state.clock += 2000;
		state.think = {
			wait: null,
			speakAfterSec: delay || null,
			speech: { ...speech, refs: [u.id] },
		};
		state.emit = (e) => {
			if (e.type === "drive_stage" && e.turn)
				store.addMemory({ origin: "user", text: "休日は庭を手入れする" });
		};
		await step();
		const drafts = store.draftAsks();
		expect(drafts).toHaveLength(1);
		store.writeWiki({ id: "gardening", title: "庭仕事", body: "花の剪定" });
		const check = () =>
			runtime.executive.evaluateAsks(
				drafts,
				{ ...gate, lastAgentSpokeAt: start, lastAgentTextLength: length },
				signal(),
			);
		state.clock = earliest - 1;
		expect((await check()).status).toBe("held");
		state.clock = earliest + 1500;
		expect(await check()).toMatchObject({
			status: "spoken",
			reason: "ready_in_think",
			utterance: speech.text,
		});
		expect(calls).not.toContain("ask_gate");
		state.clock = earliest + 30000;
		await check();
		expect(calls.filter((c) => c === "ask_gate")).toHaveLength(1);
		await runtime.stop();
	});
}

test("a short grounded question in an ongoing chat needs only Think, then expires when typing becomes a message", async () => {
	const { store, user, state, step, runtime, calls, events } = setup();
	user("昨日は雨だったね");
	const u = user("今日は晴れたので絵はがきを買ったよ");
	state.think = {
		nextAction: "ask",
		workSourceId: u.id,
		wait: null,
		speech: {
			kind: "question",
			topic: "絵はがき",
			text: "どんな絵柄を選んだの？",
			refs: [u.id],
		},
	};
	const start = state.clock;
	await step();
	const drafts = store.draftAsks();
	expect(drafts).toHaveLength(1);
	const check = (userTyping = false) =>
		runtime.executive.evaluateAsks(
			drafts,
			{
				...gate,
				lastAgentSpokeAt: start,
				lastAgentTextLength: 68,
				userTyping,
			},
			signal(),
		);
	state.clock += 8000;
	expect(await check(true)).toMatchObject({
		status: "held",
		reason: "user_busy",
	});
	state.clock += 6000;
	user("ところで集合は何時だっけ");
	state.clock += 12000;
	expect(await check()).toMatchObject({
		status: "dropped",
		reason: "conversation_changed",
	});
	expect(store.draftAsks()).toEqual([]);
	expect(events.some((e) => e.type === "ask_spoken")).toBeFalse();
	expect(calls.filter((c) => c !== "memory_consolidation")).toEqual([
		"think_decision",
	]);
	await runtime.stop();
});

test("a revised citation cannot be delivered even when a conversational sentence has no finding object", async () => {
	const { state, store, user, step, calls, runtime } = setup();
	const wiki = store.writeWiki({
		id: "rain",
		title: "雨",
		body: "窓の角度は45度",
	});
	const u = user("ガラスの反射");
	state.think = {
		nextAction: "rest",
		speech: { ...speech, refs: [u.id, "wiki:rain@" + wiki.revision] },
	};
	await step();
	const drafts = store.draftAsks();
	expect(drafts).toHaveLength(1);
	store.writeWiki({ id: "rain", title: "訂正", body: "窓の角度は30度" });
	expect(
		await runtime.executive.evaluateAsks(drafts, gate, signal()),
	).toMatchObject({
		status: "dropped",
		reason: "superseded_finding",
	});
	expect(calls).not.toContain("ask_gate");
	await runtime.stop();
});

test("the foreground can reuse relevant experience without Wiki, and never previews an unconfirmed report through it", async () => {
	const { store, state, say, calls, inputs, user, runtime } = setup();
	const u = user("後で陶器の色を教えて");
	accept(store, u, { goal: "陶器の色", quote: u.text, notify: "asked" });
	const a = settle(
		store,
		store.research()[0]!,
		[],
		state.clock,
		undefined,
		result,
	)!;
	const observation = {
		at: state.clock,
		action: "knowledge",
		outcome: "advanced",
		initiative: "self",
		goal: "陶器の色",
		remaining: "",
		refs: [],
		sources: [],
	} as const;
	store.experience.record({ ...observation, result: "白い釉薬の濃淡" });
	store.experience.record({
		...observation,
		result: "未確認の私的な結果",
		initiative: "request",
		reportAskId: a.id,
	});
	state.tools = async () => done(JSON.stringify({ reply: "", reportId: a.id }));
	expect((await say("陶器の色")).reply).toBe(a.text);
	expect(inputs[0]).toContain("白い釉薬の濃淡");
	expect(inputs[0]).not.toContain("未確認の私的な結果");
	expect(store.draftAsks()).toEqual([]);
	expect(calls).toEqual(["executive"]);
	await runtime.stop();
});

test("Enter submits before resuming any old candidate, without starting a stale Gate call", async () => {
	const { user, state, store, runtime, calls, events } = setup();
	user("夕食のことなんだけど");
	store.enqueueAsk({ ...note, at: state.clock });
	state.think = { waitForInput: true };
	runtime.setUserTyping(true);
	runtime.start();
	try {
		state.clock += 31000;
		runtime.setUserTyping(false);
		expect(await runtime.submitUserMessage("卵がないんだ")).toBe("了解");
		expect(calls).not.toContain("ask_gate");
		expect(events.some((e) => e.type === "ask_spoken")).toBeFalse();
		expect(store.draftAsks()).toEqual([]);
	} finally {
		await runtime.stop();
	}
});

test("a mistaken forget on recall, negation or quotation reanswers the original input without destructive tools", async () => {
	for (const text of [
		"合言葉を教えて。",
		"合言葉を忘れないで。",
		"『合言葉を忘れて』と言ったっけ？",
	]) {
		const { store, state, say, calls, events } = setup();
		const m = store.addMemory({ origin: "user", text: "合言葉は青いひも" });
		state.review = { intent: "other", targetQuote: null };
		let rounds = 0;
		state.tools = async (req) => {
			if (!rounds++)
				return call("forget", {
					query: m.id,
					requestQuote: text,
					fragments: ["青いひも"],
				});
			expect(req.input.at(-1)).toEqual({ role: "user", content: text });
			expect(req.tools.map((t) => t.name)).not.toContain("forget");
			expect(req.tools.map((t) => t.name)).not.toContain("memory_add");
			expect(req.instructions).toContain("元の発言に答える");
			expect(req.instructions).toContain("本人がその内容を尋ねた時だけ");
			return done("確認しました");
		};
		expect((await say(text)).reply).toBe("確認しました");
		expect(store.recentChat(1)[0]?.withdrawalCompleted).toBeUndefined();
		expect(store.withdrawalRevision).toBe(0);
		expect(store.isSuppressed(m.id)).toBeFalse();
		expect(state.reviews.map((v) => JSON.parse(v))).toEqual([
			{ message: text, requestQuote: text },
		]);
		expect(calls).toEqual(["executive", "withdrawal_review", "executive"]);
		expect(
			events.some((e) => e.type === "executive_tool" && e.name === "forget"),
		).toBeFalse();
	}
});

test("a retention-only request needs no second value-bearing model input or echo", async () => {
	const { store, state, say, calls } = setup();
	const m = store.addMemory({ origin: "user", text: "記号は青いひも" });
	state.review = { intent: "keep", targetQuote: null };
	const text = "記号は忘れないでね";
	state.tools = async () => call("forget", { query: m.id, requestQuote: text });
	const { reply } = await say(text);
	expect(reply).toContain("そのまま");
	expect(reply).not.toContain("青いひも");
	expect(store.isSuppressed(m.id)).toBeFalse();
	expect(store.withdrawalRevision).toBe(0);
	expect(calls).toEqual(["executive", "withdrawal_review"]);
});

test("only the requested subject is withdrawn, a later inquiry cannot remove a new memory across restart", async () => {
	const { root, store, state, say, user } = setup();
	const u = user("撮影会の合言葉は「青いひも」");
	const m = store.addMemory({
		origin: "user",
		text: "撮影会の合言葉は青いひも",
		refs: [u.id],
	});
	const b = store.addMemory({ origin: "user", text: "読書会の合言葉は赤い靴" });
	const message = "撮影会の合言葉は撤回するよ。復唱せず忘れて。";
	state.review = { targetQuote: "撮影会の合言葉", remaining: message };
	state.tools = async () =>
		call("forget", { query: m.id, requestQuote: message, remaining: message });
	const result = await say(message);
	expect(result.reply).toContain("今後");
	expect(store.withdrawalRevision).toBe(1);
	expect(store.recentChat(1)[0]).toMatchObject({
		withdrawalCompleted: true,
		refs: [],
	});
	expect(store.isSuppressed(b.id)).toBeFalse();
	expect(store.recentChat().some((m) => m.text === message)).toBeFalse();
	const next = setup(root);
	let n = 0;
	next.state.review = { intent: "other", targetQuote: null };
	next.state.tools = async (req) => {
		expect(JSON.stringify(req.input)).not.toContain("青いひも");
		expect(req.instructions).toContain("撤回した事実");
		expect(req.instructions).not.toContain("撮影会");
		expect(req.instructions).not.toContain("青いひも");
		return n++ === 0
			? call("forget", { query: b.id, requestQuote: message })
			: done("今の記録では確認できません。");
	};
	const asked = await next.say("さっきの撮影会の合言葉を教えて。");
	expect(asked.reply).not.toContain("どの記録");
	expect(next.store.isSuppressed(m.id)).toBeTrue();
	expect(next.store.isSuppressed(b.id)).toBeFalse();
	expect(next.store.withdrawalRevision).toBe(0);
	expect(next.state.reviews[0]).not.toContain(message);
	const replacement = next.store.addMemory({
		origin: "user",
		text: "撮影会の合言葉は白い雲",
	});
	expect(next.store.searchMemories("撮影会", 6).map((m) => m.id)).toContain(
		replacement.id,
	);
	expect(next.store.searchMemories("撮影会", 6).map((m) => m.id)).not.toContain(
		m.id,
	);
	next.state.tools = async () => done("はい");
	await next.say("こんにちは");
	next.state.tools = async (req) => {
		expect(req.instructions).not.toContain("撤回した事実");
		return done("はい");
	};
	await next.say("またね");
});

test("wrong ID, overbroad scope, an invented quote and an unavailable or uncertain decision fail before any mutation", async () => {
	for (const mode of [
		"id",
		"broad",
		"ambiguous",
		"invented",
		"missing",
		"wrong subject",
		"unclear",
		"failure",
		"duplicate",
	]) {
		const { store, state, say, calls } = setup();
		const a = store.addMemory({
			origin: "user",
			text: "撮影会の合言葉は青いひも",
		});
		const b = store.addMemory({
			origin: "user",
			text: "読書会の合言葉は赤い靴",
		});
		const requestQuote =
			mode === "ambiguous" ? "合言葉を忘れて" : "撮影会の合言葉を忘れて";
		state.review =
			mode === "failure"
				? null
				: {
						intent: mode === "unclear" ? "unclear" : "withdraw",
						targetQuote:
							mode === "ambiguous"
								? "合言葉"
								: mode === "wrong subject"
									? "読書会"
									: "撮影会の合言葉",
					};
		state.tools = async () => {
			const first = call("forget", {
				query: mode === "broad" ? "合言葉" : mode === "id" ? b.id : a.id,
				requestQuote:
					mode === "invented"
						? "撮影会の合言葉は不要"
						: mode === "missing"
							? undefined
							: requestQuote,
			});
			return mode === "duplicate"
				? { ...first, toolCalls: [...first.toolCalls, ...first.toolCalls] }
				: first;
		};
		const before = store.memoryRevision;
		expect((await say(requestQuote)).reply).toContain("変更していません");
		expect(store.withdrawalRevision).toBe(0);
		expect(store.memoryRevision).toBe(before);
		expect(store.isSuppressed(a.id)).toBeFalse();
		expect(store.isSuppressed(b.id)).toBeFalse();
		expect(calls).toEqual(["executive", "withdrawal_review"]);
	}
});

test("explicitly reviewed group withdrawal is scoped to the group and discards a fabricated continuation", async () => {
	const { store, state, say, inputs } = setup();
	const a = store.addMemory({
		origin: "user",
		text: "以前の撮影会の合言葉は青いひも",
	});
	const b = store.addMemory({
		origin: "user",
		text: "新しい撮影会の合言葉は赤い靴",
	});
	const keep = store.addMemory({
		origin: "user",
		text: "読書会の合言葉は白い雲",
	});
	const text = "撮影会の合言葉を全部忘れて。";
	state.review = {
		scope: "all",
		targetQuote: "撮影会の合言葉",
		remaining: "全部忘れて。",
	};
	state.tools = async () =>
		call("forget", {
			query: "撮影会の合言葉",
			requestQuote: text,
			remaining: "全部忘れて。",
		});
	await say(text);
	expect(inputs).toHaveLength(1);
	expect(store.isSuppressed(a.id)).toBeTrue();
	expect(store.isSuppressed(b.id)).toBeTrue();
	expect(store.isSuppressed(keep.id)).toBeFalse();
});

test("a second erroneous forget is never retried or executed after an inquiry verdict", async () => {
	const { store, state, say, calls } = setup();
	const m = store.addMemory({ origin: "user", text: "合言葉は青いひも" });
	state.review = { intent: "other", targetQuote: null };
	state.tools = async () =>
		call("forget", { query: m.id, requestQuote: "合言葉は？" });
	await say("合言葉は？");
	expect(store.isSuppressed(m.id)).toBeFalse();
	expect(calls).toEqual(["executive", "withdrawal_review", "executive"]);
});

test("a withdrawal receipt cannot cite an earlier Wiki read or replay an unconfirmed continuation", async () => {
	const { root, store, state, say, inputs, calls } = setup();
	const m = store.addMemory({ origin: "user", text: "記号は「QX-27461」" });
	store.writeWiki({ id: "old", title: "メモ", body: "QX-27461", refs: [m.id] });
	state.review = { targetQuote: "記号", remaining: "2+2は？" };
	state.tools = async () =>
		inputs.length === 1
			? call("wiki_read", { id: "old" })
			: call("forget", {
					query: m.id,
					requestQuote: "記号を忘れて",
					remaining: "その記録を表示して。",
				});
	await say("記号を忘れて。その記録を表示して。2+2は？");
	expect(calls).toEqual(["executive", "executive", "withdrawal_review"]);
	expect(store.isSuppressed(m.id)).toBeTrue();
	const cold = setup(root).store;
	expect(cold.readWiki("old")).toBeNull();
	expect(cold.recentChat()).toEqual([
		expect.objectContaining({
			role: "assistant",
			withdrawalCompleted: true,
			refs: [],
		}),
	]);
});
