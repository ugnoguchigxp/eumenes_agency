import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zodTextFormat } from "openai/helpers/zod";
import type { LunaClient, ToolTurnRequest, ToolTurnResult } from "../luna.ts";
import type { FetchLike } from "../web.ts";
import { createPersonRuntime } from "../runtime.ts";
import { createPersonStore } from "../store.ts";
import { createSandbox } from "../sandbox.ts";
import { defaultPersonConfig, type DriveEvent } from "../types.ts";
import { deliver } from "../delivery.ts";
import { permit } from "../approval.ts";
import { interestContext } from "../phases/interests.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const speechGate = {
	quietUntil: null,
	userTyping: false,
	foregroundBusy: false,
	lastProactiveAt: null,
	lastAgentSpokeAt: null,
	unansweredProactive: 0,
};
const controller = () => new AbortController();
const done = (text = "応答"): ToolTurnResult => ({
	text,
	toolCalls: [],
	opaqueOutput: [],
	usd: 0,
});
const tool = (name: string, args: unknown): ToolTurnResult => ({
	...done(""),
	toolCalls: [{ id: "call", name, arguments: JSON.stringify(args) }],
});
const base = {
	kind: "share",
	topic: "地図",
	text: "地図を調べました",
	whyForUser: "関心に一致",
	origin: "web",
} as const;
const ref = { requestId: "req", resultRef: "note:map", resultRevision: "1" };
const gateReply = (id: string, purpose = "share") => ({
	decision: "speak",
	selectedId: id,
	purpose,
	utterance: "新しい発見があります",
	reason: "共有",
	dropIds: [],
});
const waitFor = async (f: () => boolean) => {
	for (let i = 0; i < 150 && !f(); i++) await Bun.sleep(4);
	expect(f()).toBe(true);
};

function fixture(
	opts: {
		interval?: number;
		fetcher?: FetchLike;
		previousQuestionMsAgo?: number;
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "person-promises-"));
	dirs.push(dir);
	const store = createPersonStore(dir);
	const sandbox = createSandbox(store.sandboxDir);
	const events: DriveEvent[] = [];
	const calls: string[] = [];
	const state = {
		time: 200000,
		next: "rest",
		speech: null as null | {
			kind: "question" | "share";
			text: string;
			topic: string;
			refs: string[];
		},
		thinkPrompt: "",
		interestId: null as string | null,
		initiative: null as string | null,
		taskId: null as string | null,
		tools: async (_r: ToolTurnRequest) => done(),
		gate: async (_prompt: string): Promise<unknown> => {
			throw new Error("unexpected gate");
		},
		stage: (_name: string, _prompt: string): unknown => {
			throw new Error("unexpected stage");
		},
		emit: (_event: DriveEvent) => {},
	};
	const luna: LunaClient = {
		async completeTools(r) {
			calls.push(r.layer);
			return state.tools(r);
		},
		async completeStructured(r) {
			calls.push(r.schemaName);
			if (r.layer === "think") state.thinkPrompt = r.prompt;
			const value =
				r.layer === "memory"
					? {
							summary: "",
							items: [],
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						}
					: r.layer === "think"
						? {
								thought: "地図を見る",
								userFocus: "",
								nextAction: state.next,
								speech: state.speech,
								targetInterestId: state.interestId,
								initiative: state.initiative,
								targetKnowledgeUnknownId: null,
								goal: "地図",
								...(r.prompt.includes('"research"')
									? { targetResearchId: state.taskId }
									: {}),
							}
						: r.layer === "gate"
							? await state.gate(r.prompt)
							: state.stage(r.schemaName, r.prompt);
			return {
				value: r.layer === "memory" ? (value as never) : r.schema.parse(value),
				usd: 0,
			};
		},
		async webSearch() {
			calls.push("search");
			return {
				summary: "川が曲がる",
				sources: [{ title: "一次資料", url: "https://example.org/river" }],
			};
		},
	};
	if (opts.previousQuestionMsAgo !== undefined) {
		store.appendChat({
			role: "proactive",
			purpose: "question",
			text: "どの街を歩きたい？",
			askId: "previous",
			refs: [],
			at: state.time - opts.previousQuestionMsAgo,
		});
	}
	const runtime = createPersonRuntime({
		store,
		sandbox,
		luna,
		...(opts.fetcher ? { fetcher: opts.fetcher } : {}),
		config: {
			...defaultPersonConfig(dir),
			stepDelayMs: 60000,
			speakIntervalSec: opts.interval ?? 0,
		},
		now: () => state.time,
		emit: (e) => {
			events.push(e);
			state.emit(e);
		},
	});
	return { store, sandbox, state, runtime, dir, calls, events };
}

test("idle and ordinary turns use no followup schema or extra calls, timed quiet survives speech", async () => {
	const { state, runtime, calls, store } = fixture();
	await runtime.drive.step(controller().signal);
	expect(calls).toEqual(["think_decision"]);
	state.tools = async (req) => {
		expect(req.replySchema).toBeUndefined();
		expect(JSON.stringify(req.input)).not.toMatch(
			/pendingQuestion|pendingReports|"research"/,
		);
		expect(req.tools.map((t) => t.name)).not.toContain("approve_development");
		return done();
	};
	runtime.setQuiet(30);
	await runtime.submitUserMessage("やあ");
	expect(runtime.status().quietUntil).toBe(state.time + 1800000);
	expect(calls).toEqual(["think_decision", "executive"]);
	expect(store.research()).toHaveLength(0);
	runtime.setQuiet(0);
	let once = true;
	state.tools = async () => {
		if (!once) return done();
		once = false;
		return tool("set_quiet", { minutes: 90, untilReturn: true });
	};
	await runtime.submitUserMessage("離席");
	expect(runtime.status().quietUntil).toBe(state.time + 5400000);
	await runtime.submitUserMessage("復帰");
	expect(runtime.status().quietUntil).toBeNull();
});

test("the actual question survives restart, allows sharing and closes on a short answer", async () => {
	const { state, runtime, store, dir, calls } = fixture();
	const initial = store.enqueueAsk(base).ask!;
	state.gate = async () => gateReply(initial.id, "question");
	runtime.start();
	try {
		await waitFor(() => store.openQuestion() !== null);
	} finally {
		await runtime.stop();
	}
	expect(createPersonStore(dir).openQuestion()?.askId).toBe(initial.id);
	const question = store.enqueueAsk({
		...base,
		kind: "question",
		text: "次に知りたいことは？",
		topic: "次の研究",
	}).ask!;
	const share = store.enqueueAsk({
		...base,
		topic: "宇宙",
		text: "月面着陸に進展",
	}).ask!;
	state.gate = async (prompt) => {
		expect(prompt).not.toContain(question.id);
		return gateReply(share.id, "question");
	};
	const evaluate = () =>
		runtime.executive.evaluateAsks(
			store.draftAsks(),
			speechGate,
			controller().signal,
		);
	expect((await evaluate()).status).toBe("held");
	state.gate = async () => gateReply(share.id);
	expect((await evaluate()).status).toBe("spoken");
	let answer = "unrelated";
	state.tools = async (r) => {
		expect(r.replySchema).toBeDefined();
		expect(zodTextFormat(r.replySchema!, "test").schema).toBeDefined();
		return done(JSON.stringify({ reply: "わかった", answer }));
	};
	await runtime.submitUserMessage("別件");
	expect(store.openQuestion()?.askId).toBe(initial.id);
	answer = "deferred";
	await runtime.submitUserMessage("あとで");
	expect(store.openQuestion()).toBeNull();
	expect(createPersonStore(dir).openQuestion()).toBeNull();
	expect(calls.filter((c) => c === "executive")).toHaveLength(2);
});

for (const mode of ["user", "reject", "typing"]) {
	test("discard the entire in-flight gate on " + mode, async () => {
		const { store, state, runtime, events } = fixture();
		const p = store.proposeDevelopment({
			title: "計測",
			goal: "測る",
			plan: "x.ts",
		}).proposal!;
		const a = store.enqueueAsk({
			...base,
			proposalId: p.id,
			kind: "proposal",
		}).ask!;
		const b = store.enqueueAsk({
			...base,
			text: "甘夏の栽培",
			topic: "果物",
		}).ask!;
		let release: () => void = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered = false;
		state.gate = async () => {
			entered = true;
			await blocked;
			return {
				...gateReply(a.id, "permission"),
				decision: mode === "typing" ? "hold" : "speak",
				dropIds: [b.id],
			};
		};
		runtime.start();
		try {
			await waitFor(() => entered);
			if (mode === "user") await runtime.submitUserMessage("やあ");
			if (mode === "reject") runtime.rejectDevelopment(p.id);
			if (mode === "typing") {
				runtime.setUserTyping(true);
				runtime.setUserTyping(false);
			}
			release();
			await Bun.sleep(15);
			expect(
				events.some(
					(e) =>
						e.type === "ask_spoken" ||
						e.type === "ask_held" ||
						e.type === "ask_dropped",
				),
			).toBe(false);
			expect(store.listAsks().find((d) => d.id === b.id)?.status).toBe("draft");
			expect(
				store.listAsks().find((d) => d.id === a.id)?.holds,
			).toBeUndefined();
		} finally {
			release();
			await runtime.stop();
		}
	});
}

test("report survives a drop, delayed revision, send failure and restart; normal reply settles once", async () => {
	const { store, runtime, state, dir } = fixture();
	const old = store.enqueueAsk({ ...base, report: ref }).ask!;
	state.gate = async () => ({
		...gateReply(old.id, "report"),
		decision: "drop",
		dropIds: [old.id],
	});
	const decision = await runtime.executive.evaluateAsks(
		[old],
		speechGate,
		controller().signal,
	);
	expect(decision.status).toBe("held");
	expect(decision.droppedIds).toEqual([]);
	const revision = { ...ref, resultRevision: "2" };
	const newer = store.enqueueAsk({ ...base, report: revision }).ask!;
	const second = store.enqueueAsk({
		...base,
		report: { ...ref, requestId: "another" },
	}).ask!;
	state.tools = async () =>
		done(JSON.stringify({ reportId: old.id, reply: "別の話題" }));
	expect(await runtime.submitUserMessage("進捗")).toBe("別の話題");
	expect(store.draftAsks()).toHaveLength(2);
	state.tools = async () =>
		done(JSON.stringify({ reportId: newer.id, reply: "" }));
	state.emit = (e) => {
		if (e.type === "user_turn_end") throw new Error("offline");
	};
	await expect(runtime.submitUserMessage("今")).rejects.toThrow("offline");
	expect(store.draftAsks()).toHaveLength(2);
	state.emit = () => {};
	expect(await runtime.submitUserMessage("今")).toBe(base.text);
	const restored = createPersonStore(dir);
	expect(restored.draftAsks().map((a) => a.id)).toEqual([second.id]);
	expect(
		restored
			.recentChat()
			.filter((m) => m.report)
			.map((m) => m.report),
	).toEqual([revision]);
	expect(restored.enqueueAsk({ ...base, report: revision }).created).toBe(
		false,
	);
});

test("proposal approval requires prior delivery and is scoped to workspace, operation, path, expiry and cancellation", async () => {
	const { store, runtime, state, sandbox } = fixture();
	const p = store.proposeDevelopment({
		title: "試作",
		goal: "測る",
		plan: "試す",
		operations: [{ action: "write", path: "allowed.ts" }],
	}).proposal!;
	let final = false;
	state.tools = async (r) => {
		final = !final;
		return final
			? tool("approve_development", { id: p.id })
			: done(
					r.replySchema
						? JSON.stringify({ reply: "許可", answer: "answered" })
						: "応答",
				);
	};
	await runtime.submitUserMessage("どうぞ");
	expect(store.getDevProposal(p.id)?.status).toBe("pending");
	const a = store.enqueueAsk({
		...base,
		kind: "proposal",
		proposalId: p.id,
	}).ask!;
	deliver(
		store,
		a,
		{
			role: "proactive",
			purpose: "permission",
			text: "試しますか",
			at: state.time,
			refs: [],
		},
		() => {},
	);
	await runtime.submitUserMessage("どうぞ");
	const proposal = store.getDevProposal(p.id)!;
	expect(proposal.approval?.sourceId).toBe(store.latestUserId()!);
	const check = (path: string, op: "write" | "run" = "write") =>
		permit(store, sandbox, state.time, { proposal }, op, path);
	expect(check("allowed.ts")).toBe(true);
	expect(check("allowed.ts", "run")).toBe(false);
	expect(check("other.ts")).toBe(false);
	expect(
		permit(
			store,
			{ ...sandbox, dir: "elsewhere" },
			state.time,
			{ proposal },
			"write",
			"allowed.ts",
		),
	).toBe(false);
	state.time += 86400001;
	expect(check("allowed.ts")).toBe(false);
	runtime.rejectDevelopment(p.id);
	expect(check("allowed.ts")).toBe(false);
});

test("same-clock Wiki changes invalidate only the associated finding; forgotten refs stay out after restart", async () => {
	const { store, runtime, state, dir } = fixture();
	const note = store.writeWiki({
		id: "map",
		title: "地図",
		body: "初版",
		at: 42,
	});
	const finding = {
		id: note.id,
		title: note.title,
		summary: note.summary,
		refs: [],
		change: "変化",
		revision: note.revision!,
	};
	const ask = store.enqueueAsk({ ...base, finding }).ask!;
	store.writeWiki({ id: "map", title: "地図", body: "更新", at: 42 });
	expect(
		(await runtime.executive.evaluateAsk(ask, speechGate, controller().signal))
			.reason,
	).toBe("superseded_finding");
	const source = store.appendChat({
		role: "user",
		text: "好きな香り",
		refs: [],
		at: state.time,
	});
	const memory = store.addMemory({
		origin: "user",
		text: source.text,
		refs: [source.id],
	});
	const linked = store.enqueueAsk({
		...base,
		topic: "花",
		text: "薔薇を試す",
		refs: [memory.id],
	}).ask!;
	expect(store.forgetMemories(memory.id)).toBe(1);
	const restored = createPersonStore(dir);
	expect(restored.recentChat()).toHaveLength(0);
	expect(restored.draftAsks().map((a) => a.id)).not.toContain(linked.id);
	expect(restored.draftAsks().map((a) => a.id)).toContain(ask.id);
	expect(restored.enqueueAsk({ ...base, refs: [source.id] }).created).toBe(
		false,
	);
});

const edit = {
	reflection: "川の流路が判明",
	decision: "new_note",
	reason: "新資料",
	targetWikiId: null,
	newTopicId: "river",
	newTitle: "川",
	relatedWikiIds: [],
	whatToInclude: ["流路"],
	whatToOmit: [],
	newUnknowns: [],
	resolvedUnknownIds: [],
	dismissedUnknowns: [],
};
const note = {
	title: "川",
	body: "川が曲がる",
	summary: "流路の変化",
	tags: [],
	origins: ["web"],
	refs: [],
	openQuestions: [],
	append: false,
};

test("without a goal or new input, Drive investigates and hands the exact finding to ask", async () => {
	const { state, store, runtime, calls } = fixture();
	writeFileSync(join(store.sandboxDir, "inventory.csv"), "item,count\npens,3");
	state.next = "knowledge";
	let round = 0;
	state.tools = async () =>
		round++ === 0 ? tool("web_search", { query: "川" }) : done();
	state.stage = (name, prompt) => {
		if (name === "knowledge_editorial") return edit;
		if (name === "knowledge_note_draft") return note;
		expect(name).toBe("ask_draft_output");
		const result = JSON.parse(prompt);
		expect(result.recentWiki).toBeUndefined();
		expect(result.finding).toEqual({
			id: "river",
			revision: store.readWiki("river")?.revision,
			title: "川",
			summary: note.summary,
			change: edit.reflection,
			refs: ["https://example.org/river"],
		});
		return {
			reason: "発見",
			drafts: [{ ...base, refs: [] }],
			devProposal: null,
		};
	};
	await runtime.drive.step(controller().signal);
	expect(calls).toEqual([
		"think_decision",
		"knowledge",
		"search",
		"knowledge",
		"knowledge_editorial",
		"knowledge_note_draft",
		"ask_draft_output",
	]);
	const [a] = store.draftAsks();
	expect(a?.finding?.id).toBe("river");
	expect(a?.report).toBeUndefined();
	expect(store.research()).toHaveLength(0);
});

test("interrupted exploration is adopted by ID and resumed without a second search; a report is spoken once", async () => {
	const { state, store, runtime, calls, dir } = fixture();
	state.next = "knowledge";
	const ac = controller();
	state.tools = async () => tool("web_search", { query: "川" });
	state.emit = (e) => {
		if (e.type === "drive_tool" && e.name === "web_search") ac.abort();
	};
	expect((await runtime.drive.step(ac.signal)).aborted).toBe(true);
	const task = store.research()[0]!;
	expect(task.evidence?.length).toBe(1);
	expect(task.userTurnId).toBeUndefined();
	let round = 0;
	state.tools = async (r) => {
		if (r.layer === "executive") {
			const prompt = JSON.stringify(r.input);
			expect(prompt).toContain("interrupted");
			expect(prompt).not.toContain("https://example.org/river");
			return round++ === 0
				? tool("request_research", {
						goal: "川の流路",
						quote: "頼む",
						resumeId: task.id,
					})
				: done();
		}
		expect(JSON.stringify(r.input)).toContain("https://example.org/river");
		return done("続き");
	};
	await runtime.submitUserMessage("頼む");
	expect(store.research()).toHaveLength(1);
	expect(store.research()[0]?.userTurnId).toBeDefined();
	state.taskId = task.id;
	state.stage = (name) =>
		name === "knowledge_editorial"
			? {
					...edit,
					progress: {
						status: "partial",
						summary: "流路は確認",
						remaining: "年代は未確認",
						waitMinutes: 0,
					},
				}
			: note;
	await runtime.drive.step(controller().signal);
	expect(calls.filter((c) => c === "search")).toHaveLength(1);
	expect(store.research()).toHaveLength(0);
	const [a] = store.draftAsks();
	const revision = store.readWiki("river")?.revision;
	if (!revision) throw new Error("missing result revision");
	expect(a?.report).toEqual({
		requestId: task.id,
		resultRef: "note:river",
		resultRevision: revision,
	});
	state.gate = async () => gateReply(a!.id, "report");
	state.next = "rest";
	runtime.start();
	try {
		await waitFor(() => store.draftAsks().length === 0);
	} finally {
		await runtime.stop();
	}
	const restored = createPersonStore(dir);
	expect(restored.recentChat().at(-1)?.text).toContain("年代は未確認");
	expect(restored.recentChat().at(-1)?.report).toEqual(a!.report!);
	expect(restored.draftAsks()).toHaveLength(0);
});

test("waiting work stays out of think, prior interest evidence is bounded, and excerpts count once", async () => {
	const { store, state, runtime } = fixture();
	const parent = store.seedInterest("川", "地形").node;
	store.updateInterest(parent.id, { note: "反例あり" });
	const child = store.spawnInterest({
		derivedFrom: parent.id,
		topic: "古地図",
		why: "比較",
	}).node;
	for (let n = 1; n <= 3; n++)
		store.updateInterest(child.id, { note: "資料" + n });
	const interests = interestContext(store.listInterests());
	const item = interests.find((i) => i.id === child.id)!;
	expect(item.parent?.note).toBe("反例あり");
	expect(item.notes).toEqual(["資料2", "資料3"]);
	const { evidenceRefs } = await import("../evidence.ts");
	const sample = { tool: "web_search", summary: "", snippet: "" };
	expect(
		evidenceRefs([
			{ ...sample, sources: ["a", "b"] },
			{ ...sample, sources: ["b", "c"] },
		]),
	).toEqual(["a", "c"]);
	store.saveResearch([
		{
			id: "future",
			goal: "次回の地図",
			userTurnId: "u",
			waitUntil: state.time + 10_000,
		},
	]);
	state.next = "knowledge";
	state.tools = async (req) => {
		expect(JSON.stringify(req.input)).not.toContain("次回の地図");
		return done();
	};
	await runtime.drive.step(controller().signal);
	expect(store.research()).toHaveLength(1);
	expect(state.thinkPrompt).not.toContain("次回の地図");
	state.time += 10_000;
	state.next = "rest";
	await runtime.drive.step(controller().signal);
	expect(state.thinkPrompt).toContain("次回の地図");
	expect(store.draftAsks()).toHaveLength(0);
});

test("a receipt recovers an interrupted commit; an uncertain send stays out of the queue", () => {
	const { store, dir } = fixture();
	const first = store.enqueueAsk({ ...base, report: ref }).ask!;
	const other = store.enqueueAsk({
		...base,
		report: { ...ref, requestId: "other" },
	}).ask!;
	store.setAskStatus(first.id, "sending");
	store.setAskStatus(other.id, "sending");
	store.appendChat({
		at: 100,
		role: "assistant",
		askId: first.id,
		text: first.text,
		refs: [],
		report: ref,
	});
	const restored = createPersonStore(dir);
	expect(restored.draftAsks()).toHaveLength(0);
	expect(restored.listAsks().map((a) => a.status)).toEqual([
		"spoken",
		"sending",
	]);
	expect(restored.recentChat()).toHaveLength(1);
});

test("direct work is tied to the current request; approval without provenance never enables dev", async () => {
	const { store, sandbox, state, runtime } = fixture();
	const older = store.appendChat({
		role: "user",
		text: "a.ts を作成",
		at: state.time,
		refs: [],
	});
	const direct = { userId: older.id, text: older.text, quote: older.text };
	expect(permit(store, sandbox, state.time, direct, "write", "a.ts")).toBe(
		true,
	);
	const legacy = store.proposeDevelopment({
		title: "集計",
		goal: "数える",
		plan: "a.ts",
	}).proposal!;
	store.setDevProposalStatus(legacy.id, "approved");
	let round = 0;
	state.tools = async () =>
		round++ === 0
			? tool("sandbox_write", {
					path: "a.ts",
					content: "",
					directRequest: older.text,
				})
			: done();
	await runtime.submitUserMessage("他の話");
	expect(permit(store, sandbox, state.time, direct, "write", "a.ts")).toBe(
		false,
	);
	expect(sandbox.list()).toEqual([]);
	state.next = "dev";
	state.stage = (name) => {
		expect(name).toBe("ask_draft_output");
		return { reason: "許可待ち", drafts: [], devProposal: null };
	};
	await runtime.drive.step(controller().signal);
	expect(round).toBe(2);
});

test("a failed observed check stays visible in the development result", async () => {
	const { store, sandbox, state, runtime } = fixture();
	const proposal = store.proposeDevelopment({
		title: "実験",
		goal: "計測",
		plan: "測る",
		operations: [{ action: "run", path: "test.ts" }],
	}).proposal!;
	runtime.approveDevelopment(proposal.id);
	state.next = "dev";
	let count = 0;
	sandbox.run = async () => ({
		exitCode: 1,
		timedOut: false,
		aborted: false,
		stdout: "",
		stderr: "failed",
		durationMs: 1,
	});
	state.tools = async () => {
		const proposalId = proposal.id;
		count++;
		if (count === 1)
			return tool("sandbox_run", { proposalId, path: "test.ts" });
		if (count === 2)
			return tool("complete_development", {
				proposalId,
				summary: "計測を試行",
				remaining: ["仮説は未検証"],
			});
		return done();
	};
	await runtime.drive.step(controller().signal);
	const result = store.getDevProposal(proposal.id)?.result;
	expect(result?.development.checks[0]?.status).toBe("failed");
	const report = store.draftAsks()[0]!;
	expect(report.text).toContain("不合格");
	expect(report.text).toContain("仮説は未検証");
	expect(report.report?.requestId).toBe(proposal.id);
	expect(report.report?.resultRevision).toBe(result!.revision);
});

test("a revision reopens only the affected request and does not speak its old conclusion", async () => {
	const { store, state, dir } = fixture();
	const { settle } = await import("../research.ts");
	const task = { id: "req", userTurnId: "msg-1", goal: "元の調査条件を保つ" };
	store.saveResearch([task]);
	const first = store.writeWiki({
		id: "river",
		title: "川",
		body: "初版",
		at: state.time,
	});
	if (!first.revision) throw new Error("missing revision");
	settle(
		store,
		task,
		[],
		state.time,
		{
			id: first.id,
			title: first.title,
			summary: first.summary,
			revision: first.revision,
			change: "変更",
			refs: [],
		},
		{ status: "complete", summary: "旧結論", remaining: "", waitMinutes: 0 },
	);
	store.writeWiki({
		id: "mountain",
		title: "山",
		body: "別の論点",
		at: state.time,
	});
	expect(store.draftAsks()).toHaveLength(1);
	store.writeWiki({ id: "river", title: "川", body: "改訂", at: state.time });
	const restored = createPersonStore(dir);
	expect(restored.draftAsks()).toHaveLength(0);
	expect(restored.research()[0]?.id).toBe(task.id);
	expect(restored.research()[0]?.goal).toBe(task.goal);
});

const simple = {
	kind: "question" as const,
	topic: "スケッチ",
	text: "描き留めたくなるのはどんな一瞬？",
	refs: [],
};
test("one Think finishes a simple question, still subject to timing and user activity", async () => {
	const { state, store, runtime, calls } = fixture();
	state.next = "ask";
	state.speech = simple;
	const signal = controller().signal;
	expect((await runtime.drive.step(signal)).rounds).toBe(1);
	const drafts = store.draftAsks();
	expect(drafts).toHaveLength(1);
	for (const block of [
		{ quietUntil: state.time + 1 },
		{ userTyping: true },
		{ foregroundBusy: true },
		{ unansweredProactive: 5 },
	]) {
		expect(
			(
				await runtime.executive.evaluateAsks(
					drafts,
					{ ...speechGate, ...block },
					signal,
				)
			).status,
		).toBe("held");
	}
	expect(
		await runtime.executive.evaluateAsks(drafts, speechGate, signal),
	).toMatchObject({
		status: "spoken",
		utterance: simple.text,
		purpose: "question",
	});
	expect(calls).toEqual(["think_decision"]);
});
for (const condition of [
	"new chat",
	"new memory",
	"expired",
	"multiple",
	"unanswered",
]) {
	test(
		"a direct sentence still needs the full speech gate when " + condition,
		async () => {
			const { state, store, runtime, calls } = fixture();
			state.next = "ask";
			state.speech = { ...simple, kind: "share" };
			const signal = controller().signal;
			await runtime.drive.step(signal);
			const draft = store.draftAsks()[0]!;
			if (condition === "new chat")
				store.appendChat({
					role: "user",
					text: "ほかの話にしよう",
					at: state.time,
					refs: [],
				});
			if (condition === "new memory")
				store.addMemory({ text: "コーヒー", origin: "user" });
			if (condition === "expired") state.time += 30_000;
			if (condition === "multiple")
				store.enqueueAsk({ ...base, at: state.time });
			state.gate = async () => gateReply(draft.id);
			await runtime.executive.evaluateAsks(
				store.draftAsks(),
				{
					...speechGate,
					unansweredProactive: condition === "unanswered" ? 1 : 0,
				},
				signal,
			);
			expect(calls).toEqual(["think_decision", "ask_gate"]);
		},
	);
}
test("an unproductive Ask gets one retry and yields, a user turn resets the pressure", async () => {
	const { state, store, runtime, calls } = fixture();
	state.next = "ask";
	state.stage = () => ({ drafts: [], reason: "材料不足", devProposal: null });
	const signal = controller().signal;
	for (let i = 0; i < 3; i++)
		expect((await runtime.drive.step(signal)).rested).toBe(i === 2);
	expect(calls).toEqual([
		"think_decision",
		"ask_draft_output",
		"think_decision",
		"ask_draft_output",
		"think_decision",
	]);
	store.appendChat({
		role: "user",
		text: "新しい相談",
		at: state.time,
		refs: [],
	});
	await runtime.drive.step(signal);
	expect(calls.filter((x) => x === "ask_draft_output")).toHaveLength(3);
});
test("a local finding can be shared without a speculative web search or a second writing call", async () => {
	const { state, store, runtime, calls } = fixture();
	writeFileSync(join(store.sandboxDir, "river.csv"), "川,湾曲\nA,あり");
	state.next = "knowledge";
	let round = 0;
	state.tools = async () =>
		round++ === 0
			? {
					...done(),
					toolCalls: [
						{
							id: "r",
							name: "sandbox_read",
							arguments: '{"path":"river.csv"}',
						},
						{
							id: "s",
							name: "web_search",
							arguments: '{"query":"川","gap":"表の確認"}',
						},
					],
				}
			: done();
	state.stage = (name) => {
		if (name === "knowledge_editorial") return edit;
		if (name === "knowledge_note_draft")
			return {
				...note,
				origins: ["verified"],
				share: "資料によると、Aの川に湾曲があります。",
			};
		throw Error(name);
	};
	const signal = controller().signal;
	await runtime.drive.step(signal);
	expect(calls).not.toContain("search");
	expect(calls).not.toContain("ask_draft_output");
	const draft = store.draftAsks()[0]!;
	expect(draft.finding?.revision).toBe(store.readWiki("river")!.revision!);
	expect(draft.text).toContain("Aの川");
	expect(store.searchMemories("地図")[0]?.wiki?.id).toBe("river");
	state.gate = async () => gateReply(draft.id);
	await runtime.executive.evaluateAsks([draft], speechGate, signal);
	expect(calls.at(-1)).toBe("ask_gate");
});
test("local evidence requires a gap and still permits distinct external checks", async () => {
	const { state, store, runtime, calls } = fixture();
	store.writeWiki({
		id: "river",
		title: "川の観測値",
		body: "A地点の昨年の水位は30cm。",
	});
	let n = 0;
	state.tools = async (req) => {
		n++;
		if (n === 1) {
			expect(JSON.stringify(req.input)).toContain("昨年の水位は30cm");
			return tool("web_search", { query: "河川" });
		}
		if (n === 2) {
			expect(JSON.stringify(req.input)).toContain("explain_missing_evidence");
			return tool("web_search", { query: "河川", gap: "最新の水位" });
		}
		if (n === 3)
			return tool("web_search", { query: " 河川 ", gap: "同じ情報" });
		return done("水位を照合した");
	};
	expect(await runtime.submitUserMessage("川の観測値を外部と照合して")).toBe(
		"水位を照合した",
	);
	expect(calls.filter((x) => x === "search")).toHaveLength(1);
	await runtime.stop();
});

test("an unrelated sandbox file does not block a foreground web search", async () => {
	const { state, store, runtime, calls } = fixture();
	writeFileSync(join(store.sandboxDir, "inventory.csv"), "item,count\npens,3");
	let round = 0;
	state.tools = async () =>
		round++ === 0
			? tool("web_search", { query: "川の最新水位" })
			: done("水位を確認した");
	expect(await runtime.submitUserMessage("川の最新水位を調べて")).toBe(
		"水位を確認した",
	);
	expect(calls.filter((x) => x === "search")).toHaveLength(1);
	await runtime.stop();
});
test("an old finding is available by its original question in both Think and the foreground", async () => {
	const { state, store, runtime } = fixture();
	store.writeWiki({
		id: "r17",
		title: "比較表",
		body: "120回から60回",
		summary: "半減",
		lookup: ["つばめ試作"],
	});
	for (let i = 0; i < 15; i++)
		store.writeWiki({
			id: "a" + i,
			title: "別件" + i,
			body: "花の観察",
			at: Date.now() + 100 + i,
		});
	store.appendChat({
		role: "user",
		text: "つばめ試作",
		at: state.time,
		refs: [],
	});
	await runtime.drive.step(controller().signal);
	expect(JSON.parse(state.thinkPrompt).priorResearch[0].wiki.id).toBe("r17");
	state.tools = async (req) => {
		const prompt = JSON.stringify(req.input);
		expect(prompt).toContain("priorResearch");
		expect(prompt).toContain("120回から60回");
		return done();
	};
	await runtime.submitUserMessage("つばめ試作の結果は？");
	await runtime.stop();
});

test("a foreground wiki_write indexes the original request before memory consolidation", async () => {
	const { state, runtime, store, dir } = fixture();
	let wrote = false;
	state.tools = async () => {
		if (wrote) return done("記録しました");
		wrote = true;
		return tool("wiki_write", {
			id: "r17",
			title: "比較",
			body: "例外は4件中2件",
			summary: "比較済み",
		});
	};
	await runtime.submitUserMessage("つばめ試作の結果を残しておいて");
	expect(store.searchMemories("つばめ試作")[0]?.wiki?.id).toBe("r17");
	await runtime.stop();
	expect(createPersonStore(dir).searchMemories("つばめ試作")[0]?.wiki?.id).toBe(
		"r17",
	);
});

test("independent research can check two external sources in a turn", async () => {
	const { state, runtime, calls } = fixture();
	state.next = "knowledge";
	let round = 0;
	state.tools = async () =>
		round++
			? done()
			: {
					...done(),
					toolCalls: ["river course", "historical canal", "natural levee"].map(
						(query) => ({
							id: query,
							name: "web_search",
							arguments: JSON.stringify({ query, gap: "別資料で検証" }),
						}),
					),
				};
	state.stage = (name) => {
		if (name === "knowledge_editorial") return edit;
		if (name === "knowledge_note_draft")
			return { ...note, share: "流路が変化しています。" };
		throw Error(name);
	};
	await runtime.drive.step(controller().signal);
	expect(calls.filter((x) => x === "search")).toHaveLength(2);
});

test("independent checks run with a local read and recent duplicates do not spend the budget", async () => {
	const { state, store, runtime, calls, events } = fixture();
	writeFileSync(join(store.sandboxDir, "river.csv"), "川,水位\nA,30cm");
	state.next = "knowledge";
	state.stage = () => ({ ...edit, decision: "skip" });
	const signal = controller().signal;
	const priorQuery = "national river course overview";
	let round = 0;
	state.tools = async () =>
		round++ === 0 ? tool("web_search", { query: priorQuery }) : done();
	await runtime.drive.step(signal);
	expect(calls.filter((x) => x === "search")).toHaveLength(1);

	round = 0;
	state.tools = async () =>
		round++ === 0
			? {
					...done(),
					toolCalls: [
						{
							id: "local",
							name: "sandbox_read",
							arguments: '{"path":"river.csv"}',
						},
						...[
							priorQuery,
							"official gauge levels",
							"flood bulletin",
							"rainfall outlook",
						].map((query) => ({
							id: query,
							name: "web_search",
							arguments: JSON.stringify({
								query,
								gap: "公表値を照合する",
								independent: true,
							}),
						})),
					],
				}
			: done();
	await runtime.drive.step(signal);
	expect(calls.filter((x) => x === "search")).toHaveLength(3);
	expect(
		events.flatMap((event) =>
			event.type === "drive_tool" && event.name === "web_search"
				? [event.summary]
				: [],
		),
	).toEqual([
		`search: ${priorQuery}`,
		"blocked: duplicate_query",
		"search: official gauge levels",
		"search: flood bulletin",
		"blocked: turn_search_limit",
	]);
});

for (const paired of [true, false]) {
	test(
		"research offers only usable tools after " +
			(paired ? "two searches" : "a search followed by a primary source"),
		async () => {
			const pages: string[] = [];
			const { state, runtime, events, calls } = fixture({
				fetcher: async (url) => {
					pages.push(String(url));
					return new Response("一次資料に流路の記録があります。", {
						headers: { "content-type": "text/plain" },
					});
				},
			});
			state.next = "knowledge";
			state.stage = () => ({ ...edit, decision: "skip" });
			let round = 0;
			state.tools = async (req) => {
				const offered = req.tools.map((t) => t.name);
				round++;
				if (round === 1) {
					expect(offered).toContain("web_search");
					expect(offered).toContain("fetch_url");
					expect(req.instructions).toContain("残り2件");
					expect(req.parallelToolCalls).not.toBe(false);
					const first = tool("web_search", { query: "river map", gap: "流路" });
					if (!paired) return first;
					return {
						...first,
						toolCalls: [
							...first.toolCalls,
							{
								name: "web_search",
								id: "b",
								arguments: JSON.stringify({
									query: "historic canal archives",
									gap: "旧版の記録",
								}),
							},
						],
					};
				}
				if (!paired && round === 2) {
					expect(req.instructions).toContain("残り1件");
					expect(req.parallelToolCalls).toBe(false);
					expect(offered).toContain("fetch_url");
					return tool("fetch_url", {
						url: "https://example.org/river",
						gap: "一次資料の記述",
					});
				}
				expect(offered).not.toContain("web_search");
				expect(offered).not.toContain("fetch_url");
				expect(offered).toContain("wiki_read");
				expect(offered).toContain("sandbox_read");
				expect(req.instructions).not.toContain("Web検索");
				return done("流路の記録を確認した");
			};
			await runtime.drive.step(controller().signal);
			expect(round).toBe(paired ? 2 : 3);
			expect(calls.filter((x) => x === "search")).toHaveLength(paired ? 2 : 1);
			expect(pages).toHaveLength(paired ? 0 : 1);
			expect(
				events.filter((e) => e.type === "drive_tool" && e.blocked),
			).toHaveLength(0);
			expect(calls.at(-1)).toBe("knowledge_editorial");
		},
	);
}

function enqueueFinding(
	store: ReturnType<typeof createPersonStore>,
	at: number,
) {
	const n = store.writeWiki({
		id: "river",
		title: "旧河道",
		body: "旧図では川が曲がる",
		at,
	});
	return store.enqueueAsk({
		...base,
		at,
		text: "明治の地図ではこの辺りは川の曲がり角でした。",
		finding: {
			id: n.id,
			revision: n.revision!,
			title: n.title,
			summary: n.summary,
			change: "旧河道の位置を確認",
			refs: [],
		},
	}).ask!;
}

test("a finished note reaches the user after the reading interval while a previous question remains open", async () => {
	const { state, runtime, store, events, calls } = fixture({
		interval: 25,
		previousQuestionMsAgo: 24_000,
	});
	const q = store.openQuestion()!;
	expect(runtime.status().unansweredProactive).toBe(1);
	const a = enqueueFinding(store, state.time);
	const pending = store.enqueueAsk({
		...base,
		kind: "question",
		text: "次は何を調べますか？",
		at: state.time + 1,
	}).ask!;
	state.gate = async (prompt) => {
		expect(
			JSON.parse(prompt).candidates.map((c: { id: string }) => c.id),
		).toEqual([a.id]);
		return { ...gateReply(a.id), utterance: a.text, dropIds: [pending.id] };
	};
	const evaluate = (delay: number, extra = {}) =>
		runtime.executive.evaluateAsks(
			store.draftAsks(),
			{
				...speechGate,
				lastAgentSpokeAt: state.time - delay,
				unansweredProactive: 1,
				...extra,
			},
			controller().signal,
		);
	for (const check of [
		evaluate(24_999),
		evaluate(30_000, { lastAgentTextLength: 750 }),
		evaluate(44_000, { quietUntil: state.time + 1 }),
		evaluate(44_000, { unansweredProactive: 2 }),
		evaluate(44_000, { userTyping: true }),
	]) {
		expect((await check).status).toBe("held");
	}
	expect(calls).toEqual([]);
	expect(await evaluate(44_000)).toMatchObject({
		status: "spoken",
		id: a.id,
		purpose: "share",
		droppedIds: [],
	});
	expect(store.openQuestion()?.id).toBe(q.id);
	runtime.start();
	try {
		await waitFor(() => events.some((e) => e.type === "ask_held"));
		expect(events.filter((e) => e.type === "ask_held")).toMatchObject([
			{ id: a.id, reason: expect.stringContaining("発話間隔") },
		]);
		expect(events.some((e) => e.type === "ask_spoken")).toBe(false);
		expect(store.draftAsks().find((d) => d.id === a.id)?.holds ?? 0).toBe(0);
		state.time += 20_000;
		runtime.resume();
		await waitFor(() => events.some((e) => e.type === "ask_spoken"));
	} finally {
		await runtime.stop();
	}
	expect(store.recentChat().at(-1)).toMatchObject({
		role: "proactive",
		purpose: "share",
		text: a.text,
	});
	expect(store.openQuestion()?.id).toBe(q.id);
	expect(runtime.status().unansweredProactive).toBe(2);
	expect(store.draftAsks().map((d) => d.id)).toEqual([pending.id]);
});

test("a finding keeps its completed wording when the gate approves sharing without a rewrite", async () => {
	const { state, store, runtime } = fixture();
	const a = enqueueFinding(store, state.time);
	const evaluate = () =>
		runtime.executive.evaluateAsks([a], speechGate, controller().signal);
	state.gate = async () => gateReply(a.id, "question");
	expect(await evaluate()).toMatchObject({
		status: "held",
		reason: "invalid_speech_purpose",
		droppedIds: [],
	});
	state.gate = async () => ({ ...gateReply(a.id), utterance: null });
	expect(await evaluate()).toMatchObject({
		status: "spoken",
		id: a.id,
		purpose: "share",
		utterance: a.text,
	});
});

test("a queued result is spoken before a later question, and does not start another Ask", async () => {
	const { state, runtime, store, events, calls } = fixture({ interval: 25 });
	const a = enqueueFinding(store, state.time - 500);
	const question = store.enqueueAsk({
		...base,
		kind: "question",
		text: "どの街を歩きたい？",
		at: state.time,
	}).ask!;
	state.next = "ask";
	state.gate = async (prompt) => {
		expect(
			JSON.parse(prompt).candidates.map((c: { id: string }) => c.id),
		).toEqual([a.id]);
		return { ...gateReply(a.id), utterance: a.text, dropIds: [question.id] };
	};
	await runtime.drive.step(controller().signal);
	expect(calls).not.toContain("ask_draft_output");
	state.next = "rest";
	runtime.start();
	try {
		await waitFor(() => events.some((e) => e.type === "ask_spoken"));
	} finally {
		await runtime.stop();
	}
	expect(store.recentChat().at(-1)).toMatchObject({
		role: "proactive",
		purpose: "share",
		text: a.text,
	});
	expect(store.draftAsks().map((d) => d.id)).toEqual([question.id]);
	expect(events.filter((e) => e.type === "ask_dropped")).toEqual([]);
});

test("an editorial rewrite is not a learning step, and a suggested topic stays a suggestion after restart", async () => {
	const { state, store, runtime, dir } = fixture();
	const { node } = store.seedInterest("地図", "流路");
	state.next = "knowledge";
	state.initiative = "suggestion";
	state.interestId = node.id;
	let n = 0;
	state.tools = async () =>
		n++ === 0 ? tool("web_search", { query: "旧河川図" }) : done();
	state.stage = (name) =>
		name === "knowledge_editorial"
			? { ...edit, advanced: false }
			: { ...note, share: "旧図の記録を整理しました。" };
	await runtime.drive.step(controller().signal);
	expect(store.readWiki("river")).not.toBeNull();
	expect(store.getInterest(node.id)?.staleSteps).toBe(1);
	const next = createPersonStore(dir);
	expect(next.experience.context("地図")?.experiences[0]).toMatchObject({
		initiative: "suggestion",
		action: "knowledge",
		outcome: "unchanged",
		delivery: "draft",
	});
	expect(next.experience.reviewBatch()).toBeUndefined();
	await runtime.stop();
});

test("a requested investigation keeps its actual origin, timing and remaining question", async () => {
	const { store, runtime, state } = fixture();
	const user = store.appendChat({
		role: "user",
		text: "地図を調べて",
		at: state.time,
		refs: [],
	});
	store.saveResearch([{ id: "r", userTurnId: user.id, goal: "地図の流路" }]);
	state.next = "knowledge";
	state.taskId = "r";
	state.initiative = "self";
	let n = 0;
	state.tools = async () =>
		n++ === 0 ? tool("web_search", { query: "旧河川図" }) : done();
	state.stage = () => ({
		...edit,
		decision: "skip",
		advanced: true,
		progress: {
			status: "continue",
			summary: "川を確認",
			remaining: "橋の位置を確認",
			waitMinutes: 2,
		},
	});
	await runtime.drive.step(controller().signal);
	expect(store.research()[0]?.waitUntil).toBe(state.time + 120000);
	expect(store.experience.context("地図")?.experiences[0]).toMatchObject({
		initiative: "request",
		outcome: "continue",
		result: "川を確認",
		remaining: "橋の位置を確認",
		delivery: "unconfirmed",
	});
	await runtime.stop();
});

test("a suggestion cannot be stored directly as a personal preference", async () => {
	const { state, runtime, store } = fixture();
	let round = 0;
	state.tools = async () =>
		round++ === 0
			? tool("memory_add", {
					subject: "self",
					origin: "self_thought",
					kind: "preference",
					text: "陶芸が好き",
				})
			: done("提案を覚えました");
	await runtime.submitUserMessage("陶芸を勧めたい。");
	await runtime.stop();
	expect(store.selfMemories()).toHaveLength(0);
});

test("a selected, due report is not redirected by the autonomous research balance", async () => {
	const { runtime, store, state, calls } = fixture();
	const u = store.appendChat({
		role: "user",
		text: "川を確認",
		refs: [],
		at: state.time,
	});
	store.saveResearch([
		{
			id: "river",
			userTurnId: u.id,
			goal: "川の再確認",
			evidence: [
				{
					tool: "web_search",
					snippet: "川の記録",
					summary: "記録",
					sources: ["https://example.com/river"],
				},
			],
		},
	]);
	state.next = "knowledge";
	state.taskId = "river";
	let n = 0;
	state.stage = (name) => {
		if (name === "ask_draft_output")
			return { reason: "別の行動", devProposal: null, drafts: [] };
		return {
			...edit,
			decision: "skip",
			progress: {
				status: ++n < 3 ? "continue" : "complete",
				remaining: "照合",
				summary: "確認済み",
				waitMinutes: 2,
			},
		};
	};
	try {
		for (let i = 0; i < 3; i++) {
			await runtime.drive.step(controller().signal);
			state.time += 120000;
		}
		expect(calls.filter((s) => s === "knowledge_editorial")).toHaveLength(3);
		expect(calls).not.toContain("ask_draft_output");
		expect(store.research()).toHaveLength(0);
		expect(store.draftAsks()[0]?.report?.requestId).toBe("river");
	} finally {
		await runtime.stop();
	}
});
test("a revised investigation without a new wiki tracks the new report, not the discarded draft", async () => {
	const { runtime, store, state, dir } = fixture();
	const { settle } = await import("../research.ts");
	const u = store.appendChat({
		role: "user",
		text: "調査を続けて",
		refs: [],
		at: state.time,
	});
	const task = { id: "repeat", goal: "旧河道の再確認", userTurnId: u.id };
	store.saveResearch([task]);
	const saved = store.writeWiki({ id: "river", title: "川", body: "初版" });
	const previous = settle(
		store,
		task,
		[],
		state.time,
		{
			id: "river",
			revision: saved.revision!,
			title: "川",
			summary: "初版",
			change: "記録",
			refs: [],
		},
		{ status: "complete", summary: "初版", remaining: "", waitMinutes: 0 },
	)!;
	store.writeWiki({ id: "river", title: "川", body: "訂正" });
	expect(store.listAsks().find((a) => a.id === previous.id)?.status).toBe(
		"dropped",
	);
	state.next = "knowledge";
	state.taskId = task.id;
	await runtime.drive.step(controller().signal);
	const ask = store.draftAsks()[0]!;
	expect(ask.report?.requestId).toBe(task.id);
	expect(ask.finding).toBeUndefined();
	deliver(
		store,
		ask,
		{
			at: state.time,
			role: "proactive",
			purpose: "report",
			refs: [],
			text: ask.text,
		},
		() => {},
	);
	expect(
		createPersonStore(dir).experience.context(task.goal)?.experiences[0]
			?.delivery,
	).toBe("spoken");
	await runtime.stop();
});

for (const source of ["memory_search", "wiki_read"] as const) {
	test(`a skipped note still tracks ${source} and ignores unrelated chat when tracing a self-directed result`, async () => {
		const { runtime, store, state, dir } = fixture();
		const u = store.appendChat({
			role: "user",
			text: "花を買った",
			refs: [],
			at: state.time,
		});
		const unrelated = store.addMemory({
			origin: "user",
			text: u.text,
			refs: [u.id],
		});
		const memory =
			source === "memory_search"
				? store.addMemory({
						origin: "self_thought",
						text: "古地図で水門を発見",
						refs: [],
					})
				: null;
		if (!memory)
			store.writeWiki({ id: "river", title: "古地図", body: "水門を発見" });
		state.next = "knowledge";
		state.initiative = "self";
		let n = 0;
		state.tools = async () =>
			n++ === 0
				? tool(source, memory ? { query: "古地図" } : { id: "river" })
				: done();
		state.stage = () => ({
			...edit,
			decision: "skip",
			advanced: true,
			reflection: "水門の位置を特定",
		});
		try {
			await runtime.drive.step(controller().signal);
		} finally {
			await runtime.stop();
		}
		const view = () =>
			createPersonStore(dir).experience.context("地図")?.experiences[0];
		expect(view()?.result).toBe("水門の位置を特定");
		store.forgetMemories(unrelated.id);
		expect(view()?.result).toBe("水門の位置を特定");
		if (memory) store.forgetMemories(memory.id);
		else store.writeWiki({ id: "river", title: "訂正", body: "別の位置" });
		expect(store.experience.context("地図")).toBeUndefined();
		expect(view()).toBeUndefined();
	});
}

test("a continuation loses withdrawn evidence and the plan derived from it before the next Think", async () => {
	const { runtime, store, state, dir } = fixture();
	const memory = store.addMemory({
		origin: "self_thought",
		text: "古地図で水門を発見",
		refs: [],
	});
	store.saveResearch([{ id: "gates", userTurnId: "u", goal: "地図" }]);
	state.next = "knowledge";
	state.taskId = "gates";
	let n = 0;
	state.tools = async () =>
		n++ === 0 ? tool("memory_search", { query: "古地図" }) : done();
	state.stage = () => ({
		...edit,
		decision: "skip",
		progress: {
			status: "continue",
			remaining: "水門の現地を確認",
			summary: "水門を発見",
			waitMinutes: 0,
		},
	});
	try {
		await runtime.drive.step(controller().signal);
		const pending = store.research()[0]!;
		expect(pending.evidence?.[0]?.localRefs).toEqual([memory.id]);
		expect(pending.waitUntil).toBe(0);
		expect(pending.next).toContain("水門");
		store.forgetMemories(memory.id);
		const restored = createPersonStore(dir);
		expect(restored.researchForPrompt()[0]?.next).toBeUndefined();
		expect(restored.research()[0]?.evidence).toEqual([]);
		let gather = "";
		state.tools = async (r) => {
			gather = JSON.stringify(r.input);
			return done();
		};
		await runtime.drive.step(controller().signal);
		expect(state.thinkPrompt).not.toContain("水門");
		expect(gather).toContain("地図");
		expect(gather).not.toContain("水門");
		expect(gather).not.toContain("previousEvidence");
		expect(store.research()).toHaveLength(0);
		expect(store.draftAsks()[0]?.report?.requestId).toBe("gates");
	} finally {
		await runtime.stop();
	}
});

test("forgetting evidence withdraws a pending report and preserves just the original assignment", async () => {
	const { store, dir, state } = fixture();
	const { settle } = await import("../research.ts");
	const source = store.addMemory({
		origin: "self_thought",
		text: "水門の調査記録",
		refs: [],
	});
	const task = { id: "river", userTurnId: "msg-user", goal: "古地図を調べる" };
	store.saveResearch([task]);
	const item = {
		tool: "memory_search",
		summary: "検索",
		snippet: "水門",
		localRefs: [source.id],
	};
	const report = settle(store, task, [item], state.time, undefined, {
		status: "complete",
		summary: "水門の位置を特定",
		remaining: "",
		waitMinutes: 0,
	})!;
	expect(store.draftAsks()[0]?.id).toBe(report.id);
	store.forgetMemories(source.id);
	const next = createPersonStore(dir);
	expect(next.draftAsks()).toHaveLength(0);
	expect(next.listAsks().find((a) => a.id === report.id)?.decisionReason).toBe(
		"source_withdrawn",
	);
	expect(next.researchForPrompt()).toEqual([task]);
});

test("the remaining plan keeps its dependencies even when older snippets roll off", async () => {
	const { store, state } = fixture();
	const { settle } = await import("../research.ts");
	const source = store.addMemory({
		origin: "self_thought",
		text: "橋",
		refs: [],
	});
	const task = { id: "bridges", userTurnId: "msg-user", goal: "記録の比較" };
	store.saveResearch([task]);
	const recent = Array.from({ length: 4 }, (_, i) => ({
		tool: "web_search",
		summary: "資料" + i,
		snippet: "一覧",
	}));
	settle(
		store,
		task,
		[
			{
				tool: "memory_search",
				summary: "検索",
				snippet: "橋",
				localRefs: [source.id],
			},
			...recent,
		],
		state.time,
		undefined,
		{
			status: "continue",
			summary: "川",
			remaining: "橋の長さ",
			waitMinutes: 5,
		},
	);
	expect(store.research()[0]?.evidence).toEqual(recent);
	expect(store.researchForPrompt()[0]?.next).toBe("橋の長さ");
	store.forgetMemories(source.id);
	const current = store.researchForPrompt()[0]!;
	expect(current.next).toBeUndefined();
	expect(current.evidence).toEqual(recent);
});

test("forgetting the memory used for a new note also withdraws its pending share", async () => {
	const { runtime, store, state, dir } = fixture();
	const source = store.addMemory({
		origin: "self_thought",
		text: "旧地図には橋があった",
		refs: [],
	});
	state.next = "knowledge";
	state.initiative = "self";
	let n = 0;
	state.tools = async () =>
		n++ === 0 ? tool("memory_search", { query: "旧地図" }) : done();
	state.stage = (name) =>
		name === "knowledge_editorial"
			? { ...edit, advanced: true }
			: { ...note, share: "橋の位置がわかったよ" };
	try {
		await runtime.drive.step(controller().signal);
	} finally {
		await runtime.stop();
	}
	expect(store.readWiki("river")?.refs).toContain(source.id);
	expect(store.draftAsks()).toHaveLength(1);
	store.forgetMemories(source.id);
	const next = createPersonStore(dir);
	expect(next.draftAsks()).toHaveLength(0);
	expect(next.readWiki("river")).toBeNull();
	expect(next.experience.context("地図")).toBeUndefined();
});
