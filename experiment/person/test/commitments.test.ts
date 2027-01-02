import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zodTextFormat } from "openai/helpers/zod";
import {
	codexWebNoteWriter,
	type NoteWriter,
} from "../../../runtime/agenda/web-research.ts";
import {
	StructuredOutputError,
	type LunaClient,
	type ToolTurnRequest,
	type ToolTurnResult,
} from "../luna.ts";
import { parseFeedText, type FetchLike } from "../web.ts";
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
		webResearch?: NoteWriter;
		stepDelayMs?: number | null;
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
		thinkInstructions: "",
		verificationOffered: [] as boolean[],
		think: {} as Record<string, unknown>,
		workRelevant: true,
		interestId: null as string | null,
		initiative: null as string | null,
		taskId: null as string | null,
		tools: async (_r: ToolTurnRequest) => done(),
		gate: async (_prompt: string): Promise<unknown> => {
			throw new Error("unexpected gate");
		},
		stage: (
			_name: string,
			_prompt: string,
			_request: Parameters<LunaClient["completeStructured"]>[0],
		): unknown => {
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
			if (r.schemaName === "optional_work_relevance")
				return {
					value: r.schema.parse({ relevant: state.workRelevant }),
					usd: 0,
				};
			if (r.layer === "think") {
				state.thinkPrompt = r.prompt;
				state.thinkInstructions = r.instructions;
				state.verificationOffered.push(
					JSON.stringify(zodTextFormat(r.schema, r.schemaName).schema).includes(
						'"verify"',
					),
				);
			}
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
								...state.think,
							}
						: r.layer === "gate"
							? await state.gate(r.prompt)
							: state.stage(r.schemaName, r.prompt, r);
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
		...(opts.webResearch ? { webResearch: opts.webResearch } : {}),
		config: {
			...defaultPersonConfig(dir),
			stepDelayMs: opts.stepDelayMs === undefined ? 60000 : opts.stepDelayMs,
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

test("the Agenda search writer runs beside replies and delivers the sourced result once", async () => {
	const goal = "市が公開した橋の開通資料を調べる";
	const user =
		"手元の情報を先に教えて。あと橋の開通資料を調べて。個人用メモは A123。";
	const source = "https://example.org/bridge";
	const search = Promise.withResolvers<string>();
	const started = Promise.withResolvers<string>();
	const { writer } = codexWebNoteWriter({
		today: () => "2027-01-02",
		turn: async (prompt) => {
			started.resolve(prompt);
			return { text: await search.promise, searches: 1, usage: null };
		},
	});
	const { runtime, store, state, calls } = fixture({ webResearch: writer });
	const nextReply = Promise.withResolvers<ToolTurnResult>();
	const replies = [
		tool("request_research", { goal, quote: user, web: true }),
		done("手元の資料では建設中です。開通資料も確認します。"),
	];
	state.tools = async (request) => {
		expect(request.tools.map((item) => item.name)).not.toContain("web_search");
		expect(request.tools.map((item) => item.name)).not.toContain("fetch_url");
		return replies.shift() ?? nextReply.promise;
	};
	state.gate = async () => gateReply(store.draftAsks()[0]!.id, "report");
	runtime.start();
	try {
		expect(await runtime.submitUserMessage(user)).toContain("建設中です");
		const prompt = await started.promise;
		expect(prompt).toEndWith(goal);
		expect(prompt).not.toContain("A123");
		expect(store.research()[0]).toMatchObject({
			goal,
			web: true,
			notify: "completion",
		});
		const second = runtime.submitUserMessage("別件を教えて");
		await waitFor(() => runtime.status().foregroundBusy);
		search.resolve(
			`題: 橋の開通\n要約: 市は4月1日開通と発表しました。\n---\n経緯と開通時刻の詳細。\n\n## 出典\n- [市の発表](${source})`,
		);
		await waitFor(() => store.draftAsks().some((a) => !!a.report));
		expect(store.recentChat().some((m) => m.report)).toBeFalse();
		nextReply.resolve(done("別件の回答です。"));
		expect(await second).toBe("別件の回答です。");
		await waitFor(() => store.recentChat().some((m) => !!m.report));
		const reports = store.recentChat().filter((m) => m.report);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.text).toContain(source);
		expect(store.readWiki("橋の開通")).toMatchObject({
			refs: expect.arrayContaining([source]),
			body: expect.stringContaining("開通時刻の詳細"),
		});
		expect(store.research()).toHaveLength(0);
		expect(store.draftAsks()).toHaveLength(0);
		expect(calls).not.toContain("search");
	} finally {
		nextReply.resolve(done());
		await runtime.stop();
	}
});

test("a repeated queued search uses one job and a cancelled result cannot create a note or report", async () => {
	const searches: AbortSignal[] = [];
	const result = Promise.withResolvers<Awaited<ReturnType<NoteWriter>>>();
	const { runtime, store, state } = fixture({
		webResearch: async (_, _delegate, signal) => {
			searches.push(signal!);
			return result.promise;
		},
	});
	const goal = "橋の開通を調べる";
	const say = (quote: string, args = {}) => {
		let sent = false;
		state.tools = async () => {
			if (sent) return done();
			sent = true;
			return tool("request_research", { goal, quote, web: true, ...args });
		};
		return runtime.submitUserMessage(quote);
	};
	runtime.start();
	try {
		await say("橋について調べて");
		await waitFor(() => searches.length === 1);
		const id = store.research()[0]!.id;
		await say("同じ橋の検索をお願い");
		expect(store.research().map((task) => task.id)).toEqual([id]);
		await say("その調査は取り消して", { resumeId: id, cancel: true });
		expect(searches).toHaveLength(1);
		expect(searches[0]?.aborted).toBeTrue();
		result.resolve({
			title: "取消済み",
			summary: "古い調査結果",
			markdown: "## 出典\n- [資料](https://example.org/old)",
		});
		await Bun.sleep(0);
		expect(store.research()).toEqual([]);
		expect(store.listWiki()).toEqual([]);
		expect(store.draftAsks()).toEqual([]);
	} finally {
		await runtime.stop();
	}
});

test("an unfinished delegated search is saved on shutdown and resumes on startup", async () => {
	const old = Promise.withResolvers<Awaited<ReturnType<NoteWriter>>>();
	const searches: AbortSignal[] = [];
	const { dir, runtime, store } = fixture({
		webResearch: async (_, _delegate, signal) => {
			searches.push(signal!);
			return searches.length === 1
				? old.promise
				: {
						title: "再開した調査",
						summary: "開通は4月1日です。",
						markdown: "## 出典\n- [公開資料](https://example.org/bridge)",
					};
		},
	});
	const user = store.appendChat({
		role: "user",
		text: "橋の開通を調べて",
		at: 1,
		refs: [],
	});
	store.saveResearch([
		{
			id: "bridge",
			goal: user.text,
			userTurnId: user.id,
			web: true,
			notify: "asked",
		},
	]);
	runtime.start();
	try {
		await waitFor(() => searches.length === 1);
		await runtime.stop();
		expect(searches[0]?.aborted).toBeTrue();
		expect(createPersonStore(dir).research()[0]?.id).toBe("bridge");
		runtime.start();
		await waitFor(() =>
			store.draftAsks().some((a) => a.report?.requestId === "bridge"),
		);
		old.resolve({
			title: "古い調査",
			summary: "古い結果",
			markdown: "## 出典\n- [古い資料](https://example.org/old)",
		});
		await Bun.sleep(0);
		expect(searches).toHaveLength(2);
		expect(store.research()).toEqual([]);
		expect(store.draftAsks().map((a) => a.request?.notify)).toEqual(["asked"]);
		expect(store.listWiki().map((note) => note.title)).toEqual([
			"再開した調査",
		]);
	} finally {
		await runtime.stop();
	}
});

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
	const independent = store.enqueueAsk({
		...base,
		topic: "空",
		text: "雲の高さ",
	}).ask!;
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
	expect(restored.draftAsks().map((a) => a.id)).toEqual([independent.id]);
	expect(restored.listAsks().find((a) => a.id === ask.id)?.text).toBe(ask.text);
	expect(restored.draftAsks().map((a) => a.id)).not.toContain(ask.id);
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

for (const action of ["curiosity", "knowledge", "ask"] as const) {
	test(`declining unrelated ${action} preserves only an independent conversational sentence`, async () => {
		const { runtime, store, state, calls, events } = fixture();
		await runtime.submitUserMessage("庭の手入れを考えよう");
		await runtime.submitUserMessage("今朝は雲の形が面白かったよ");
		const current = store.latestUserId()!;
		state.next = action;
		if (action === "ask")
			state.interestId = store.seedInterest("剪定", "庭の手入れ").node.id;
		state.workRelevant = false;
		state.think = {
			goal: "庭の剪定方法",
			workSourceId: action === "curiosity" ? null : current,
			speech: {
				kind: "question",
				text: "どんな形に見えた？",
				topic: "雲",
				refs: [current],
			},
		};
		const signal = controller().signal;
		try {
			expect(await runtime.drive.step(signal)).toMatchObject({
				rested: true,
				waitForInput: true,
			});
			expect(calls.filter((n) => n === "optional_work_relevance")).toHaveLength(
				action === "curiosity" ? 0 : 1,
			);
			expect(calls).not.toContain("knowledge");
			expect(calls).not.toContain("curiosity_output");
			expect(calls).not.toContain("ask_draft_output");
			const drafts = store.draftAsks();
			if (action === "ask") {
				expect(drafts).toHaveLength(0);
			} else {
				expect(drafts).toHaveLength(1);
				expect(drafts[0]).toMatchObject({
					whyForUser: "雲",
					interestId: null,
					refs: [current],
				});
				expect(
					events.find((e) => e.type === "drive_stage" && e.turn),
				).toMatchObject({ turn: { speech: "question", wait: null } });
				expect(
					events.some((e) => e.type === "drive_stage" && e.turn?.withheld),
				).toBeFalse();
				expect(
					await runtime.executive.evaluateAsks(drafts, speechGate, signal),
				).toMatchObject({
					status: "spoken",
					reason: "ready_in_think",
					utterance: "どんな形に見えた？",
				});
				expect(calls).not.toContain("ask_gate");
			}
		} finally {
			await runtime.stop();
		}
	});
}

test("a rejected task cannot carry an older topic into a paired sentence through mixed references", async () => {
	const { runtime, store, state } = fixture();
	await runtime.submitUserMessage("庭の手入れを考えよう");
	const old = store.latestUserId()!;
	await runtime.submitUserMessage("雲の話をしよう");
	const current = store.latestUserId()!;
	state.next = "knowledge";
	state.workRelevant = false;
	state.think = { goal: "剪定", workSourceId: current };
	state.speech = {
		kind: "question",
		text: "庭木も気になる？",
		topic: "剪定",
		refs: [old, current],
	};
	try {
		expect((await runtime.drive.step(controller().signal)).rested).toBeTrue();
		expect(store.draftAsks()).toEqual([]);
	} finally {
		await runtime.stop();
	}
});

test("switching from booking UI through snacks, motors and robots suspends optional work and keeps an accepted request", async () => {
	const { runtime, store, state, calls } = fixture();
	const original = store.appendChat({
		role: "user",
		text: "予約サービスでの自己決定をABテストで測れますか？",
		at: state.time,
		refs: [],
	});
	const unknown = store.addKnowledgeUnknown({
		topic: "広告型予約UIの二軸評価設計",
		question: "予約数と比較・納得をどう測るか",
		why: "直接測った根拠が不足",
	}).unknown!;
	store.updateKnowledgeUnknown(unknown.id, "pursue");
	state.think = {
		workSourceId: original.id,
		targetKnowledgeUnknownId: unknown.id,
		goal: unknown.question,
	};
	const signal = controller().signal;
	try {
		for (const [index, text] of [
			"他の話題に切り替えよう。柿の種がどうやってうまれたかのエピソードしってる？",
			"アイスクリームコーンを深堀りしてみたいな",
			"ニコラ・テスラがモーターの発明者であってますよね？",
			"モーターには必ず磁石が必要になりますか？",
			"レアアースって大体磁石じゃないですか、何処で使いますか？",
			"2027年はロボットの年になるそうです。ロボットを作る上で何が重要パーツになりますか？",
			"逆に発想の転換で大きく前進したプロダクトとか、機器とかありますか？",
		].entries()) {
			await runtime.submitUserMessage(text);
			state.next = index % 2 === 0 ? "knowledge" : "ask";
			if (index === 2) {
				state.think.workSourceId = store.latestUserId();
				state.workRelevant = false;
			}
			expect(await runtime.drive.step(signal)).toMatchObject({
				rested: true,
				waitForInput: true,
			});
			state.think.workSourceId = original.id;
			state.workRelevant = true;
		}
		expect(calls).not.toContain("knowledge");
		expect(calls).not.toContain("ask_draft_output");
		expect(
			calls.filter((name) => name === "optional_work_relevance"),
		).toHaveLength(1);
		expect(store.getKnowledgeUnknown(unknown.id)?.status).toBe("pursue");

		const request = {
			id: "promised",
			goal: "予約UIの比較指標の資料を確認",
			userTurnId: original.id,
			notify: "asked",
		} as const;
		store.saveResearch([request]);
		state.next = "knowledge";
		state.taskId = request.id;
		const results = [
			tool("web_search", { query: "予約UI 比較指標" }),
			done("指標候補"),
		];
		state.tools = async () => results.shift() ?? done();
		state.stage = () => ({
			...edit,
			decision: "skip",
			progress: {
				status: "complete",
				summary: "予約と比較指標の違い",
				remaining: "",
				waitMinutes: 0,
			},
		});
		expect((await runtime.drive.step(signal)).rested).toBeFalse();
		expect(store.draftAsks()[0]?.report?.requestId).toBe(request.id);
		expect(calls.filter((name) => name === "search")).toHaveLength(1);

		const user = store.appendChat({
			role: "user",
			text: "予約サービスの話に戻ろう。比較のしやすさを測る指標はありますか？",
			at: state.time,
			refs: [],
		});
		state.think.workSourceId = user.id;
		state.stage = () => {
			throw Error("unexpected phase");
		};
		expect((await runtime.drive.step(signal)).rested).toBeFalse();
		expect(calls.at(-1)).toBe("knowledge");
	} finally {
		await runtime.stop();
	}
});

test("after a topic change, rest waits for a new source and the same source cannot wake research twice", async () => {
	const goal = "予約UIにおける比較行動の測定";
	const url = "https://example.org/new-booking-study";
	const rss = `<rss><channel><item><title>${goal}</title><link>${url}</link><guid>new</guid><description>公開された実測資料</description></item></channel></rss>`;
	const { runtime, state, store, events, calls } = fixture({
		stepDelayMs: null,
		fetcher: async () => new Response(rss),
	});
	const feed = store.addFeed(
		"調査フィード",
		"https://example.org/feed.xml",
	).source;
	const old = store.appendChat({
		role: "user",
		text: goal,
		at: state.time,
		refs: [],
	});
	store.appendChat({
		role: "user",
		text: "モーターには磁石が必要ですか？",
		at: state.time,
		refs: [],
	});
	state.next = "knowledge";
	state.think = { workSourceId: old.id, goal, nextThinkInSec: 1 };
	state.tools = async (request) => {
		expect(JSON.stringify(request.input)).toContain(url);
		return done();
	};
	state.emit = (event) => {
		if (event.type === "drive_scheduled" && event.nextThinkAt !== null)
			state.time = event.nextThinkAt;
	};
	store.writeWiki({
		id: "earlier",
		title: goal,
		body: "以前のメモ",
		origins: ["self_thought"],
	});
	runtime.start();
	try {
		await waitFor(() =>
			events.some(
				(event) => event.type === "drive_scheduled" && event.source === "input",
			),
		);
		const article = parseFeedText(rss, feed.id, feed.name, state.time)[0]!;
		// The new source, rather than the preceding user turn, supports this retry.
		state.think.workSourceId = `feed:${article.id}`;
		const added = await runtime.pollFeedsNow();
		expect(added).toBe(1);
		await waitFor(() => calls.includes("knowledge"));
		await waitFor(
			() =>
				events.filter(
					(event) =>
						event.type === "drive_scheduled" && event.source === "input",
				).length === 2,
		);
		expect(await runtime.pollFeedsNow()).toBe(0);
		expect(calls.filter((name) => name === "knowledge")).toHaveLength(1);
	} finally {
		await runtime.stop();
	}
});

test("six editorial items repeat only editing and preserve the same evidence for the note", async () => {
	const { runtime, state, store, calls } = fixture();
	const user = store.appendChat({
		role: "user",
		text: "予約サービスのABテストで比べる指標の資料に戻ろう",
		at: state.time,
		refs: [],
	});
	state.next = "knowledge";
	state.think = { workSourceId: user.id, goal: "予約UIの二軸評価" };
	const responses = [
		tool("web_search", { query: "validated scales perceived choice autonomy" }),
		done("予約転換と選択の納得度"),
	];
	state.tools = async () => responses.shift() ?? done();
	const prompts: string[] = [];
	state.stage = (name, prompt, request) => {
		if (name === "knowledge_editorial") {
			prompts.push(prompt);
			expect(request.instructions).toContain("最大5件");
			if (prompts.length === 1) {
				const parsed = request.schema.safeParse({
					...edit,
					whatToInclude: Array(6).fill("指標候補"),
				});
				if (parsed.success) throw Error("six items must fail validation");
				expect(parsed.error.issues[0]).toMatchObject({
					path: ["whatToInclude"],
					code: "too_big",
				});
				throw new StructuredOutputError(name, parsed.error.issues);
			}
			expect(request.instructions).toContain(
				"前回は whatToInclude の上限を超えました",
			);
			return edit;
		}
		expect(name).toBe("knowledge_note_draft");
		expect(prompt).toContain("https://example.org/river");
		return { ...note, sharing: "record" };
	};
	try {
		await runtime.drive.step(controller().signal);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toBe(prompts[0]!);
		expect(calls.filter((name) => name === "search")).toHaveLength(1);
		expect(store.readWiki("river")?.refs).toContain(
			"https://example.org/river",
		);
	} finally {
		await runtime.stop();
	}
});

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

test("only the initial seed choice gets search guidance, and a grounded Ask survives memory changes during Think and cooldown", async () => {
	const { store, state, runtime, calls } = fixture({ interval: 25 });
	const signal = controller().signal;
	store.seedInterest("空の色", "何を観察するか");
	try {
		await runtime.drive.step(signal);
		expect(state.thinkInstructions).toContain("会話前の seed");
		expect(state.thinkInstructions).not.toContain("同じ共感や要約");
		await runtime.submitUserMessage("街のスケッチを始めたよ");
		const id = store.latestUserId()!;
		state.next = "ask";
		state.speech = { ...simple, refs: [id] };
		state.think = { workSourceId: id };
		state.emit = (event) => {
			if (event.type === "drive_stage" && event.turn)
				store.addMemory({ text: "庭の花", origin: "user" });
		};
		await runtime.drive.step(signal);
		expect(state.thinkInstructions).not.toContain("会話前の seed");
		const drafts = store.draftAsks();
		store.addMemory({ text: "夜は読書", origin: "user" });
		const gate = { ...speechGate, lastAgentSpokeAt: state.time };
		state.time += 26000;
		expect(
			await runtime.executive.evaluateAsks(drafts, gate, signal),
		).toMatchObject({
			reason: "ready_in_think",
			utterance: simple.text,
		});
		expect(calls).not.toContain("ask_gate");
	} finally {
		await runtime.stop();
	}
});

for (const share of [false, true]) {
	test(`a conversational follow-up preserves autonomous exploration and timing with speech=${share}`, async () => {
		const { runtime, store, state, calls } = fixture();
		const signal = controller().signal;
		const u = store.appendChat({
			role: "user",
			text: "橋を渡る時に音が変わるよ",
			at: state.time,
			refs: [],
		});
		const a = store.appendChat({
			role: "assistant",
			text: "音の変わり目って面白いね。",
			at: state.time,
			refs: [],
			replyTo: u.id,
		});
		const text = "手前・橋の上・渡った先で音を比べてみたいな。";
		state.next = "curiosity";
		state.initiative = "self";
		state.think = {
			goal: "構造による響きの違い",
			nextThinkInSec: 37,
			waitForInput: false,
		};
		state.speech = share
			? { kind: "share", topic: "橋の音", text, refs: [u.id, a.id] }
			: null;
		state.stage = () => ({
			interpretation: "橋桁の構造が気になる",
			spawns: [],
			updates: [],
			knowledgeUnknownTriages: [],
		});
		try {
			// Complete the initial memory batch before counting speech and exploration.
			runtime.drive.memory.request();
			await waitFor(() => store.consolidatedUserId() === u.id);
			expect(calls).toEqual(["memory_consolidation"]);
			calls.length = 0;
			expect(await runtime.drive.step(signal)).toMatchObject({
				independent: true,
				rested: false,
				nextThinkInSec: 37,
				rounds: 2,
			});
			expect(state.thinkInstructions).toContain("同じ共感や要約");
			const drafts = store.draftAsks();
			expect(drafts).toHaveLength(share ? 1 : 0);
			if (share)
				expect(
					await runtime.executive.evaluateAsks(drafts, speechGate, signal),
				).toMatchObject({
					status: "spoken",
					reason: "ready_in_think",
					utterance: text,
				});
			expect(calls).toEqual(["think_decision", "curiosity_output"]);
		} finally {
			await runtime.stop();
		}
	});
}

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
			let target = draft;
			if (condition === "new chat") {
				expect(store.draftAsks()).toEqual([]);
				expect(
					await runtime.executive.evaluateAsks([draft], speechGate, signal),
				).toMatchObject({ status: "dropped", reason: "conversation_changed" });
				expect(calls).toEqual(["think_decision"]);
				target = store.enqueueAsk({
					...base,
					text: "新しい話に関する発見",
				}).ask!;
			}
			state.gate = async () => gateReply(target.id);
			const evaluation = await runtime.executive.evaluateAsks(
				store.draftAsks(),
				{
					...speechGate,
					unansweredProactive: condition === "unanswered" ? 1 : 0,
				},
				signal,
			);
			expect(calls).toEqual(["think_decision", "ask_gate"]);
			if (condition === "new chat")
				expect(evaluation).toMatchObject({ status: "spoken", id: target.id });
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
	const user = store.appendChat({
		role: "user",
		text: "新しい相談",
		at: state.time,
		refs: [],
	});
	state.think = { workSourceId: user.id };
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
		state.interestId = store.spawnInterest({
			topic: "地図",
			why: "自分の調査",
			derivedFrom: null,
		}).node.id;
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

const verifyGoal = "川辺市立資料館の開館年と移転年を市の沿革で照合する";
const checkedNote = {
	title: "資料館の沿革",
	summary: "市の沿革によると、開館は1980年、移転は1995年です。",
	markdown:
		"開館と移転を区別。\n\n## 出典\n- [市の沿革](https://example.org/history)",
};

test("a promised completion is delivered once without resolving the assistant's open reply question", async () => {
	const { runtime, store, state, events, calls } = fixture({
		interval: 25,
		stepDelayMs: null,
		webResearch: async () => checkedNote,
	});
	const quote = "資料館の沿革を確認したら教えて";
	const replies = [
		tool("request_research", {
			quote,
			goal: verifyGoal,
			notify: "completion",
			web: true,
		}),
		done("確認してお知らせします。訪問日はいつですか？"),
	];
	state.tools = async () => replies.shift()!;
	await runtime.submitUserMessage(quote);
	const reply = store.recentChat(1)[0]!;
	const wait = {
		mode: "question",
		sourceId: reply.id,
		until: "日程の返事",
	} as const;
	state.think = { waitForInput: true, wait };
	state.gate = async (prompt) => {
		const candidates = JSON.parse(prompt).candidates;
		expect(candidates).toHaveLength(1);
		expect(candidates[0].report).toBeTrue();
		return gateReply(candidates[0].id, "report");
	};
	runtime.start();
	try {
		await waitFor(
			() => !!store.draftAsks()[0]?.report && !!store.conversation().wait,
		);
		const [report] = store.draftAsks();
		store.enqueueAsk({ ...base, at: state.time });
		runtime.setUserTyping(true);
		state.time += 26000;
		runtime.setUserTyping(false);
		await waitFor(() => events.some((e) => e.type === "ask_spoken"));
		expect(store.recentChat(1)[0]).toMatchObject({
			text: report!.text,
			purpose: "report",
		});
		expect(store.conversation().wait).toEqual(wait);
		expect(runtime.status().unansweredProactive).toBe(0);
		expect(store.draftAsks().map((d) => d.text)).toEqual([base.text]);
		expect(
			(
				await runtime.executive.evaluateAsks(
					store.draftAsks(),
					speechGate,
					controller().signal,
				)
			).status,
		).toBe("held");
		expect(calls.filter((c) => c === "ask_gate")).toHaveLength(1);
	} finally {
		await runtime.stop();
	}
});

for (const correctsReply of [true, false]) {
	test(`a question permits a sourced correction but no optional follow-up (correction=${correctsReply})`, async () => {
		const { runtime, store, state, calls, events } = fixture({
			interval: 25,
			stepDelayMs: null,
			webResearch: async () => checkedNote,
		});
		// The date differs by just one field. Treating this as a near-duplicate
		// of the lookup result would suppress the correction before Gate.
		state.tools = async () =>
			done(
				"市の沿革によると、開館は1995年、移転は1995年です。いつ行く予定ですか？",
			);
		await runtime.submitUserMessage("資料館の開館年は？");
		const id = store.latestUserId()!;
		const reply = store.recentChat(1)[0]!;
		const wait = {
			mode: "question",
			sourceId: reply.id,
			until: "予定の返事",
		} as const;
		state.next = "verify";
		state.think = {
			goal: verifyGoal,
			workSourceId: id,
			waitForInput: true,
			wait,
		};
		state.gate = async (prompt) => {
			const [candidate] = JSON.parse(prompt).candidates;
			expect(candidate.verifiesReply).toBe(reply.id);
			return {
				...gateReply(candidate.id),
				correctsReply,
				utterance: correctsReply ? checkedNote.summary : "展示も豊富です。",
			};
		};
		runtime.start();
		try {
			await waitFor(() => store.listWiki().length === 1);
			expect(store.draftAsks()).toHaveLength(1);
			expect(calls).not.toContain("ask_gate");
			runtime.setUserTyping(true);
			state.time += 26000;
			runtime.setUserTyping(false);
			await waitFor(() =>
				events.some((e) => e.type === "ask_spoken" || e.type === "ask_dropped"),
			);
			expect(events.filter((e) => e.type === "ask_spoken")).toHaveLength(
				correctsReply ? 1 : 0,
			);
			expect(store.conversation().wait).toEqual(wait);
			if (correctsReply) {
				expect(store.recentChat(1)[0]?.text).toContain("1980年");
				expect(store.recentChat(1)[0]?.text).toContain(
					"https://example.org/history",
				);
			}
			expect(store.draftAsks()).toHaveLength(0);
			expect(calls.filter((c) => c === "ask_gate")).toHaveLength(1);
		} finally {
			await runtime.stop();
		}
	});
}

test("the same first Think can check an unverified factual answer, without asking permission or scheduling a second Think", async () => {
	const finish = Promise.withResolvers<Awaited<ReturnType<NoteWriter>>>();
	const searches: string[] = [];
	const { runtime, store, state, calls, events } = fixture({
		interval: 25,
		stepDelayMs: null,
		webResearch: async (goal) => {
			searches.push(goal);
			return finish.promise;
		},
	});
	state.tools = async (request) => {
		expect(request.replySchema).toBeUndefined();
		expect(request.instructions).toContain("検索の明示依頼や許可を待たず");
		return done("1995年だと思います。必要なら資料を確認します。");
	};
	await runtime.submitUserMessage(
		"川辺市立資料館が開館したのはいつ？ 手元の管理番号は private-123",
	);
	expect(calls).toEqual(["executive"]);
	const id = store.latestUserId()!;
	state.next = "verify";
	state.think = { goal: verifyGoal, workSourceId: id, waitForInput: true };
	runtime.start();
	try {
		await waitFor(() => searches.length === 1);
		expect(searches).toEqual([verifyGoal]);
		expect(state.verificationOffered).toEqual([true]);
		expect(store.research()[0]).toMatchObject({
			verification: true,
			web: true,
			userTurnId: id,
		});
		expect(store.research()[0]?.notify).toBeUndefined();
		expect(store.draftAsks()).toEqual([]);
		expect(calls).not.toContain("optional_work_relevance");
		state.next = "rest";
		finish.resolve(checkedNote);
		await waitFor(() => store.draftAsks().length === 1);
		const draft = store.draftAsks()[0]!;
		expect(draft.finding?.refs).toEqual(["https://example.org/history"]);
		expect(draft.report).toBeUndefined();
		expect(draft.userTurnId).toBe(id);
		expect(store.searchMemories("資料館の沿革")[0]?.wiki?.id).toBe(
			draft.finding?.id,
		);
		expect(runtime.drive.hasNewMaterial()).toBeFalse();
		expect(events.filter((e) => e.type === "ask_created")).toHaveLength(1);
		expect(calls.filter((c) => c === "think_decision")).toHaveLength(1);
		expect(calls).not.toContain("ask_draft_output");
		expect(calls).not.toContain("ask_gate");
		state.gate = async (prompt) => {
			expect(prompt).toContain("https://example.org/history");
			return {
				...gateReply(draft.id),
				utterance: "先ほどの回答を訂正します。" + checkedNote.summary,
			};
		};
		runtime.setUserTyping(true);
		state.time += 26000;
		runtime.setUserTyping(false);
		await waitFor(() => events.some((e) => e.type === "ask_spoken"));
		expect(store.recentChat(1)[0]?.text).toContain("1980年");
		expect(calls.filter((c) => c === "ask_gate")).toHaveLength(1);
		expect(searches).toHaveLength(1);
	} finally {
		finish.resolve(undefined);
		await runtime.stop();
	}
});

for (const mode of [
	"new message",
	"quiet",
	"listen",
	"unverified",
	"promoted",
] as const) {
	test("background verification respects " + mode, async () => {
		const finish = Promise.withResolvers<Awaited<ReturnType<NoteWriter>>>();
		const searches: string[] = [];
		const { state, store, runtime, events } = fixture({
			interval: 25,
			webResearch: async (goal) => {
				searches.push(goal);
				return finish.promise;
			},
		});
		await runtime.submitUserMessage("資料館の開館年は？");
		const id = store.latestUserId()!;
		state.next = "verify";
		state.think = {
			workSourceId: id,
			goal: verifyGoal,
			waitForInput: true,
			...(mode === "listen"
				? { wait: { mode, sourceId: id, until: "次の相談" } }
				: {}),
		};
		runtime.start();
		try {
			await waitFor(() => searches.length === 1);
			state.next = "rest";
			state.think = { waitForInput: true };
			if (mode === "new message")
				await runtime.submitUserMessage("今日は庭の話にしよう");
			if (mode === "quiet") runtime.setQuiet(15);
			if (mode === "promoted") {
				let called = false;
				const quote = "その調査の結果を聞いたら教えて";
				state.tools = async (request) => {
					if (called) return done("結果を保管します");
					called = true;
					expect(JSON.stringify(request.input)).toContain("verification");
					return tool("request_research", {
						goal: verifyGoal,
						quote,
						web: true,
						notify: "asked",
					});
				};
				await runtime.submitUserMessage(quote);
				expect(store.research()[0]?.notify).toBe("asked");
				expect(store.research()[0]?.verification).toBeUndefined();
			}
			finish.resolve(
				mode === "unverified"
					? { ...checkedNote, markdown: "出典なし" }
					: checkedNote,
			);
			await waitFor(() => store.research().length === 0);
			expect(searches).toEqual([verifyGoal]);
			expect(store.listWiki()).toHaveLength(mode === "unverified" ? 0 : 1);
			expect(events.some((e) => e.type === "ask_spoken")).toBeFalse();
			if (mode === "promoted") {
				expect(store.draftAsks()).toHaveLength(1);
				expect(store.draftAsks()[0]?.report).toBeDefined();
			} else expect(store.draftAsks()).toEqual([]);
		} finally {
			finish.resolve(undefined);
			await runtime.stop();
		}
	});
}

test("verification is scoped to one real answer and disabled after a tool call, on startup, or with no writer", async () => {
	const { state, runtime, store } = fixture({
		webResearch: async () => {
			throw Error("unexpected search");
		},
	});
	try {
		const step = () => runtime.drive.step(controller().signal);
		await step();
		await runtime.submitUserMessage("こんにちは");
		await step();
		await step();
		let first = true;
		state.tools = async () => {
			if (!first) return done("過去のメモを確認しました");
			first = false;
			return tool("memory_search", { query: "資料館" });
		};
		await runtime.submitUserMessage("前のメモを参照して");
		await step();
		expect(state.verificationOffered).toEqual([false, true, false, false]);
		expect(store.research()).toEqual([]);
	} finally {
		await runtime.stop();
	}
	const local = fixture();
	await local.runtime.submitUserMessage("こんにちは");
	await local.runtime.drive.step(controller().signal);
	expect(local.state.verificationOffered).toEqual([false]);
	await local.runtime.stop();
});

test("a new private question can grow from nothing, a seed or a dormant project while the partner holds the floor", async () => {
	const { runtime, state, store, calls, events } = fixture();
	const u = store.appendChat({
		role: "user",
		text: "私が続きを書くね",
		at: state.time,
		refs: [],
	});
	const dormant = store.spawnInterest({
		topic: "風紋",
		why: "砂丘の記録",
		derivedFrom: null,
		axis: "self",
		at: 1,
	}).node;
	store.updateInterest(dormant.id, { status: "dormant", at: 2 });
	for (let i = 0; i < 18; i++)
		store.spawnInterest({
			topic: "庭の草木" + i,
			why: "会話",
			axis: "user",
			derivedFrom: null,
			at: 3 + i,
		});
	const seed = store.seedInterest("星のまたたき", "観察候補", 100).node;
	runtime.setQuiet(1);
	state.next = "curiosity";
	state.initiative = "self";
	state.stage = (stage, prompt) => {
		expect(stage).toBe("curiosity_output");
		expect(prompt).not.toContain(u.text);
		const { goal, targetInterestId } = JSON.parse(prompt);
		expect(targetInterestId ?? null).toBe(state.interestId);
		return {
			interpretation: "形を比べる",
			updates: [],
			knowledgeUnknownTriages: [],
			spawns: [
				{
					topic: goal,
					why: "不思議に感じた",
					axis: "self",
					origin: "self_thought",
					derivedFrom: state.interestId,
				},
			],
		};
	};
	const signal = controller().signal;
	try {
		for (const [id, goal] of [
			[null, "貝殻の渦の向き"],
			[seed.id, "大気のゆらぎ"],
			[dormant.id, "風の向きと砂の波"],
		] as const) {
			state.interestId = id;
			state.think = {
				goal,
				waitForInput: false,
				nextThinkInSec: 37,
				speech: { ...simple, refs: [u.id] },
				...(id
					? {}
					: { wait: { mode: "partner", sourceId: u.id, until: "交代まで" } }),
			};
			expect(await runtime.drive.step(signal)).toMatchObject({
				rested: false,
				independent: true,
				rounds: 2,
				nextThinkInSec: 37,
			});
			expect(
				JSON.parse(state.thinkPrompt).interests.map(
					(i: { id: string }) => i.id,
				),
			).toContain(dormant.id);
			expect(
				store
					.listInterests()
					.some((i) => i.topic === goal && i.axis === "self"),
			).toBeTrue();
		}
		expect(store.getInterest(seed.id)?.axis).toBe("bridge");
		expect(calls.filter((n) => n === "curiosity_output")).toHaveLength(3);
		expect(calls).not.toContain("optional_work_relevance");
		expect(calls).not.toContain("knowledge");
		expect(store.conversation().wait?.sourceId).toBe(u.id);
		expect(store.draftAsks()).toHaveLength(0);
		expect(events.at(-1)).toMatchObject({
			type: "drive_done",
			requested: "curiosity",
			executed: "curiosity",
			independent: true,
		});
	} finally {
		await runtime.stop();
	}
});

test("a self-directed investigation needs no chat source, but cannot borrow a stale request or undo a chosen timer", async () => {
	const { runtime, state, store, calls, events } = fixture();
	const old = store.appendChat({
		role: "user",
		text: "以前の相談",
		at: state.time,
		refs: [],
	});
	store.appendChat({
		role: "user",
		text: "別の話題",
		at: state.time,
		refs: [],
	});
	store.addMemory({ text: "私の好きな果物", origin: "user" });
	state.next = "knowledge";
	state.initiative = "self";
	state.think = { goal: "雨粒の形", nextThinkInSec: 51, waitForInput: false };
	const signal = controller().signal;
	state.tools = async (req) => {
		expect(JSON.stringify(req.input)).not.toContain("私の好きな果物");
		return done();
	};
	try {
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: false,
			independent: true,
			nextThinkInSec: 51,
		});
		state.think.workSourceId = old.id;
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: true,
			waitForInput: false,
			nextThinkInSec: 51,
		});
		expect(events.at(-1)).toMatchObject({
			requested: "knowledge",
			executed: "rest",
		});
		state.think.workSourceId = null;
		state.think.targetInterestId = "missing";
		state.think.waitForInput = true;
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: true,
			waitForInput: true,
		});
		expect(calls.filter((n) => n === "knowledge")).toHaveLength(1);
		expect(calls).not.toContain("optional_work_relevance");
	} finally {
		await runtime.stop();
	}
});

test("a later personal topic has to pass Gate and cannot rely on an invented reference", async () => {
	const { runtime, store, state, calls } = fixture();
	const interest = store.spawnInterest({
		topic: "水滴",
		why: "形の違い",
		derivedFrom: null,
	}).node;
	store.appendChat({
		role: "user",
		text: "ひと区切りだね",
		at: state.time,
		refs: [],
	});
	const signal = controller().signal;
	try {
		await runtime.drive.step(signal);
		state.initiative = "self";
		state.next = "ask";
		state.speech = {
			kind: "share",
			topic: "水滴",
			text: "露の一粒に景色が逆さまに映っていたよ。",
			refs: ["missing"],
		};
		await runtime.drive.step(signal);
		expect(store.draftAsks()).toHaveLength(0);
		state.speech.refs = [interest.id];
		await runtime.drive.step(signal);
		const drafts = store.draftAsks();
		expect(drafts).toHaveLength(1);
		state.gate = async () => ({
			...gateReply(drafts[0]!.id),
			decision: "drop",
			dropIds: [drafts[0]!.id],
			utterance: null,
		});
		expect(
			(await runtime.executive.evaluateAsks(drafts, speechGate, signal)).status,
		).not.toBe("spoken");
		expect(calls.filter((n) => n === "ask_gate")).toHaveLength(1);
		expect(calls).not.toContain("optional_work_relevance");
	} finally {
		await runtime.stop();
	}
});

test("an early material wake preserves the 120-second plan across a longer rest and a seed can wake input-only sleep", async () => {
	const rss =
		"<rss><channel><item><title>雲</title><link>https://example.org/cloud</link><guid>cloud</guid></item></channel></rss>";
	const { runtime, state, store, events, calls } = fixture({
		stepDelayMs: null,
		fetcher: async () => new Response(rss),
	});
	const scheduled = () => events.filter((e) => e.type === "drive_scheduled");
	const target = state.time + 120000;
	state.think = { nextThinkInSec: 120, waitForInput: false };
	runtime.start();
	try {
		await waitFor(() => scheduled().length === 1);
		store.addFeed("観察", "https://example.org/feed");
		state.time += 2000;
		state.think = { nextThinkInSec: 1800, waitForInput: false };
		expect(await runtime.pollFeedsNow()).toBe(1);
		await waitFor(() => scheduled().length === 2);
		expect(runtime.status().drive.nextThinkAt).toBe(target);
		state.time = target;
		state.think = { waitForInput: true };
		runtime.seedInterest("深海");
		await waitFor(() => scheduled().length === 3);
		expect(scheduled().at(-1)).toMatchObject({
			source: "input",
			nextThinkAt: null,
		});
		runtime.seedInterest("火山");
		await waitFor(() => scheduled().length === 4);
		expect(state.thinkPrompt).toContain("火山");
		expect(calls.filter((n) => n === "think_decision")).toHaveLength(4);
		expect(events.filter((e) => e.type === "drive_start").at(-1)).toMatchObject(
			{ trigger: "seed" },
		);
	} finally {
		await runtime.stop();
	}
});

test("a self-chosen bridge can continue privately across a reply, keeping its deadline and the partner's turn", async () => {
	const { runtime, store, state, events, calls } = fixture({
		stepDelayMs: null,
	});
	const bridge = store.spawnInterest({
		topic: "音の広がり",
		axis: "bridge",
		origin: "self_thought",
		why: "街で確かめたい",
		derivedFrom: null,
	}).node;
	store.appendChat({
		role: "user",
		text: "朝は静かだね",
		at: state.time,
		refs: [],
	});
	state.next = "curiosity";
	state.initiative = "self";
	state.interestId = bridge.id;
	state.think = {
		goal: "音が響く条件",
		nextThinkInSec: 120,
		waitForInput: false,
	};
	state.stage = () => ({
		interpretation: "音の反射を比べたい",
		spawns: [],
		updates: [],
		knowledgeUnknownTriages: [],
	});
	const target = state.time + 120000;
	runtime.start();
	try {
		await waitFor(() => runtime.status().drive.nextThinkAt === target);
		expect(calls).toContain("curiosity_output");
		state.time += 10000;
		state.next = "rest";
		state.initiative = null;
		state.interestId = null;
		state.tools = async () => {
			state.think = {
				waitForInput: true,
				wait: {
					mode: "partner",
					sourceId: store.latestUserId(),
					until: "次の発言",
				},
			};
			return done("青い扉を開けた。");
		};
		await runtime.submitUserMessage("一行ずつ交代しよう。次は私が書くね");
		await waitFor(
			() => events.filter((e) => e.type === "drive_scheduled").length === 2,
		);
		expect(runtime.status().drive.nextThinkAt).toBe(target);
		expect(store.conversation().wait?.mode).toBe("partner");
		expect(store.getInterest(bridge.id)?.axis).toBe("bridge");
		expect(store.draftAsks()).toHaveLength(0);
	} finally {
		await runtime.stop();
	}
});

const conversationInterest = {
	topic: "橋の響き",
	why: "材質による違いを確かめたい",
	derivedFrom: null,
	axis: "bridge",
	origin: "user",
} as const;

for (const mode of ["partner", "listen"] as const) {
	test(`a question sparked by the user keeps its own deadline across ${mode} and continues silently`, async () => {
		const { runtime, store, state, events, calls } = fixture({
			stepDelayMs: null,
		});
		const plans = () => events.filter((e) => e.type === "drive_scheduled");
		const start = state.time;
		await runtime.submitUserMessage("橋を渡ると音が変わるよ");
		state.next = "curiosity";
		state.initiative = "self";
		state.think = {
			goal: "響きの違い",
			nextThinkInSec: 20,
			waitForInput: false,
		};
		state.stage = (name, prompt) => {
			expect(name).toBe("curiosity_output");
			expect(JSON.parse(prompt)).not.toHaveProperty("recentChat");
			return {
				interpretation: "音を比較",
				spawns: state.interestId ? [] : [conversationInterest],
				updates: [],
				knowledgeUnknownTriages: [],
			};
		};
		runtime.start();
		try {
			await waitFor(() => plans().length === 1);
			expect(plans()[0]?.personalAt).toBe(start + 20000);
			const bridge = store.listInterests()[0]!;
			expect(bridge).toMatchObject({
				...conversationInterest,
				status: "active",
			});
			// A seed wakes the fixture at the model's chosen time without real sleeps.
			state.time += 20000;
			state.interestId = bridge.id;
			state.think = {
				goal: "継ぎ目と中央の比較",
				nextThinkInSec: 30,
				waitForInput: false,
			};
			runtime.seedInterest("雲");
			await waitFor(() => plans().length === 2);
			expect(plans()[1]?.personalAt).toBe(start + 50000);
			expect(calls.filter((c) => c === "curiosity_output")).toHaveLength(2);
			state.time += 5000;
			state.next = "rest";
			state.initiative = null;
			state.interestId = null;
			state.tools = async () => {
				state.think = {
					waitForInput: true,
					wait: { mode, sourceId: store.latestUserId(), until: "次の発言" },
				};
				return done("わかった");
			};
			await runtime.submitUserMessage(
				mode === "partner" ? "次は私の番" : "今は聞いていて",
			);
			await waitFor(() => plans().length === 3);
			expect(plans()[2]).toMatchObject({
				personalAt: start + 50000,
				nextThinkAt: start + 50000,
			});
			state.time += 25000;
			state.next = "knowledge";
			state.initiative = "self";
			state.interestId = bridge.id;
			state.think = {
				goal: "材質の資料を読む",
				nextThinkInSec: 37,
				waitForInput: false,
			};
			state.tools = async (r) => {
				expect(r.layer).toBe("knowledge");
				expect(JSON.stringify(r.input)).toContain(bridge.id);
				expect(JSON.stringify(r.input)).not.toContain("userMemories");
				return done();
			};
			runtime.seedInterest("地図");
			await waitFor(() => plans().length === 4);
			expect(plans()[3]?.personalAt).toBe(start + 87000);
			expect(store.getInterest(bridge.id)).toMatchObject({
				...conversationInterest,
				steps: 1,
			});
			expect(store.conversation().wait?.mode).toBe(mode);
			expect(store.draftAsks()).toHaveLength(0);
			expect(calls.filter((c) => c !== "memory_consolidation")).toEqual([
				"executive",
				"think_decision",
				"curiosity_output",
				"think_decision",
				"curiosity_output",
				"executive",
				"think_decision",
				"think_decision",
				"knowledge",
			]);
			expect(
				events.some((e) => e.type === "drive_stage" && e.rejectedInterest),
			).toBeFalse();
		} finally {
			await runtime.stop();
		}
	});
}

test("only a visible, live, self-selected bridge can continue privately, without widening speech", async () => {
	const { runtime, store, state, events, calls } = fixture();
	const signal = controller().signal;
	const bridge = store.spawnInterest(conversationInterest).node;
	const old = store.appendChat({
		role: "user",
		text: "前の相談",
		refs: [],
		at: state.time,
	});
	await runtime.submitUserMessage("別の話をしよう");
	state.next = "curiosity";
	state.initiative = "self";
	state.interestId = bridge.id;
	state.speech = { ...simple, refs: [store.latestUserId()!, bridge.id] };
	try {
		// The first decision still checks the new exchange. Mixed refs cannot
		// become a paired sentence through a private exploration exemption.
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: true,
			independent: false,
		});
		expect(store.draftAsks()).toHaveLength(0);
		const rejection = events.find(
			(e) => e.type === "drive_stage" && e.rejection,
		);
		expect(rejection).toMatchObject({
			rejection: "invalid_interest",
			rejectedInterest: {
				shown: true,
				exists: true,
				axis: "bridge",
				origin: "user",
				status: "active",
				initiative: "self",
				privateTurn: false,
			},
		});
		if (rejection?.type !== "drive_stage") throw Error("missing rejection");
		expect(JSON.stringify(rejection.rejectedInterest)).not.toContain(
			bridge.topic,
		);
		expect(JSON.stringify(rejection.rejectedInterest)).not.toContain(bridge.id);
		state.speech = null;
		store.writeWiki({
			id: "arrival",
			title: "新着資料",
			body: "雲の発生について",
			refs: ["https://example.org/weather"],
		});
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: true,
			independent: false,
		});
		expect(JSON.parse(state.thinkPrompt).newMaterials).toHaveLength(1);
		expect(state.thinkInstructions).not.toContain("axis=user は本人だけ");
		const own = store.spawnInterest({
			...conversationInterest,
			topic: "潮汐",
			axis: "self",
			origin: "self_thought",
		}).node;
		const userOnly = store.spawnInterest({
			...conversationInterest,
			topic: "通勤",
			axis: "user",
		}).node;
		state.speech = { ...simple, refs: [own.id] };
		state.next = "ask";
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: true,
			independent: false,
		});
		expect(state.thinkInstructions).toContain("axis=user は本人だけ");
		state.speech = null;
		state.next = "knowledge";
		for (const fields of [
			{ initiative: null },
			{ initiative: "request" },
			{ initiative: "suggestion" },
			{ goal: " " },
			{ workSourceId: old.id },
			{ targetInterestId: userOnly.id },
			{ targetInterestId: "missing" },
		]) {
			state.think = fields;
			expect(await runtime.drive.step(signal)).toMatchObject({
				independent: false,
				rested: true,
			});
		}
		expect(
			events.some(
				(e) => e.type === "drive_stage" && e.rejectedInterest?.exists === false,
			),
		).toBeTrue();
		state.think = {};
		for (const status of ["dormant", "saturated"] as const) {
			store.updateInterest(bridge.id, { status });
			expect(await runtime.drive.step(signal)).toMatchObject({
				independent: false,
				rested: true,
			});
		}
		store.updateInterest(bridge.id, { status: "active", at: 1 });
		for (const topic of [
			"珊瑚",
			"飛行場",
			"夜明け",
			"望遠鏡",
			"貝殻",
			"収穫祭",
			"釉薬",
		])
			store.spawnInterest({ ...conversationInterest, topic, at: state.time });
		expect(await runtime.drive.step(signal)).toMatchObject({
			independent: false,
			rested: true,
		});
		expect(state.thinkPrompt).not.toContain(bridge.id);
		expect(
			events.some(
				(e) =>
					e.type === "drive_stage" &&
					e.rejectedInterest?.exists &&
					!e.rejectedInterest.shown,
			),
		).toBeTrue();
		expect(store.forgetMemories(bridge.topic)).toBeGreaterThan(0);
		expect(store.getInterest(bridge.id)).toBeNull();
		expect(await runtime.drive.step(signal)).toMatchObject({
			rested: true,
			independent: false,
		});
		expect(store.draftAsks()).toHaveLength(0);
		expect(
			calls.every((c) =>
				["executive", "think_decision", "memory_consolidation"].includes(c),
			),
		).toBeTrue();
	} finally {
		await runtime.stop();
	}
});

test("a private bridge can pursue only a shown open question belonging to that same interest", async () => {
	const { runtime, store, state, calls, events } = fixture();
	const signal = controller().signal;
	try {
		await runtime.submitUserMessage("橋を渡ったよ");
		await runtime.drive.step(signal);
		const bridge = store.spawnInterest(conversationInterest).node;
		const [hidden, other, shown] = [
			"歩道の振動",
			"気温の測定",
			"路面の材質",
		].map(
			(question, index) =>
				store.addKnowledgeUnknown({
					topic: question,
					question,
					why: "観測",
					interestId: index === 1 ? "elsewhere" : bridge.id,
				}).unknown!,
		);
		state.next = "knowledge";
		state.initiative = "self";
		state.interestId = bridge.id;
		for (const q of [hidden!, other!]) {
			state.think = { goal: q.question, targetKnowledgeUnknownId: q.id };
			expect(await runtime.drive.step(signal)).toMatchObject({
				independent: false,
				rested: true,
			});
		}
		state.think = {
			goal: shown!.question,
			targetKnowledgeUnknownId: shown!.id,
		};
		expect(await runtime.drive.step(signal)).toMatchObject({
			independent: true,
			rested: false,
		});
		store.updateKnowledgeUnknown(shown!.id, "dismissed");
		expect(await runtime.drive.step(signal)).toMatchObject({
			independent: false,
			rested: true,
		});
		expect(calls.filter((c) => c === "knowledge")).toHaveLength(1);
		expect(
			events.filter(
				(e) => e.type === "drive_stage" && e.rejection === "invalid_question",
			),
		).toHaveLength(3);
	} finally {
		await runtime.stop();
	}
});

test("a conversational timer followed by input-only rest cannot consume a later personal appointment", async () => {
	const { runtime, store, state, events, calls } = fixture({
		stepDelayMs: null,
	});
	const plans = () =>
		events.filter((event) => event.type === "drive_scheduled");
	const start = state.time;
	state.next = "curiosity";
	state.initiative = "self";
	state.think = {
		goal: "潮の満ち引き",
		nextThinkInSec: 120,
		waitForInput: false,
	};
	state.stage = () => ({
		interpretation: "月の位置と比較したい",
		spawns: [],
		updates: [],
		knowledgeUnknownTriages: [],
	});
	runtime.start();
	try {
		await waitFor(() => plans().length === 1);
		expect(runtime.status().drive.nextThinkAt).toBe(start + 120000);
		state.time = start + 25000;
		state.next = "rest";
		state.initiative = null;
		state.think = { goal: "", nextThinkInSec: 60, waitForInput: false };
		await runtime.submitUserMessage("散歩に行ってきたよ");
		await waitFor(() => plans().length === 2);
		expect(plans()[1]).toMatchObject({
			nextThinkAt: start + 85000,
			personalAt: start + 120000,
		});

		// Advance the fixture clock and wake the same runtime loop without sleeping.
		state.time = start + 85000;
		state.think = { waitForInput: true };
		runtime.seedInterest("海");
		await waitFor(() => plans().length === 3);
		expect(runtime.status().drive.nextThinkAt).toBe(start + 120000);
		expect(state.thinkInstructions).not.toContain("自分で決めた探索の再開時刻");

		state.time = start + 120000;
		runtime.seedInterest("月");
		await waitFor(() => plans().length === 4);
		expect(state.thinkInstructions).toContain("自分で決めた探索の再開時刻");
		expect(plans().at(-1)).toMatchObject({
			source: "input",
			nextThinkAt: null,
		});
		expect(calls.filter((c) => c === "think_decision")).toHaveLength(4);
		expect(store.draftAsks()).toHaveLength(0);
	} finally {
		await runtime.stop();
	}
});

test("a self-chosen visible question needs no parent interest or conversation, even while listening", async () => {
	const { runtime, store, state, calls, events } = fixture();
	const user = store.appendChat({
		role: "user",
		text: "私の話を聞いて",
		at: state.time,
		refs: [],
	});
	store.addMemory({ origin: "user", text: "個人用の覚え書き" });
	const unbound = store.addKnowledgeUnknown({
		topic: "霜柱",
		question: "地中の水はどのように氷に供給されるか",
		why: "観察から生まれた問い",
	}).unknown!;
	const signal = controller().signal;
	const wait = {
		mode: "listen",
		sourceId: user.id,
		until: "話が終わるまで",
	} as const;
	state.next = "knowledge";
	state.initiative = "self";
	state.think = {
		goal: unbound.question,
		targetKnowledgeUnknownId: unbound.id,
		wait,
	};
	state.tools = async (req) => {
		const data = JSON.stringify(req.input);
		expect(data).toContain(unbound.id);
		expect(data).not.toContain("個人用の覚え書き");
		return done();
	};
	try {
		expect(await runtime.drive.step(signal)).toMatchObject({
			independent: true,
			rested: false,
		});
		expect(state.thinkPrompt).toContain("個人用の覚え書き");
		store.updateKnowledgeUnknown(unbound.id, "pursue");
		state.think = {
			goal: "別の実験を探す",
			targetKnowledgeUnknownId: unbound.id,
		};
		expect(await runtime.drive.step(signal)).toMatchObject({
			independent: true,
			rested: false,
		});
		expect(state.thinkPrompt).not.toContain("個人用の覚え書き");
		expect(store.conversation().wait).toEqual(wait);
		expect(calls.filter((c) => c === "knowledge")).toHaveLength(2);
		expect(calls).not.toContain("optional_work_relevance");
		expect(store.draftAsks()).toHaveLength(0);
		store.updateKnowledgeUnknown(unbound.id, "dismissed");
		expect(await runtime.drive.step(signal)).toMatchObject({
			independent: false,
			rested: true,
		});
		expect(
			events.some(
				(e) => e.type === "drive_stage" && e.rejection === "invalid_question",
			),
		).toBeTrue();
		expect(calls.filter((c) => c === "knowledge")).toHaveLength(2);
	} finally {
		await runtime.stop();
	}
});

test("unrelated, stale, hidden and mismatched questions cannot be promoted to personal work", async () => {
	const { runtime, store, state, calls } = fixture();
	const old = store.appendChat({
		role: "user",
		text: "先週の話",
		at: state.time,
		refs: [],
	});
	store.appendChat({
		role: "user",
		text: "今日は別の話",
		at: state.time,
		refs: [],
	});
	const unknowns = [
		"湖に映る空の明るさ",
		"地震の初期微動の距離減衰",
		"卵の殻の強度",
	].map(
		(question) =>
			store.addKnowledgeUnknown({ topic: question, question, why: "実験" })
				.unknown!,
	);
	const interest = store.seedInterest("自転車", "試す").node;
	state.next = "knowledge";
	state.initiative = "self";
	const signal = controller().signal;
	try {
		for (const fields of [
			{ targetKnowledgeUnknownId: unknowns[0]!.id },
			{ targetKnowledgeUnknownId: unknowns[1]!.id, workSourceId: old.id },
			{
				targetKnowledgeUnknownId: unknowns[2]!.id,
				targetInterestId: interest.id,
			},
			{ targetKnowledgeUnknownId: unknowns[2]!.id, initiative: "request" },
		]) {
			state.think = { ...fields, goal: "問いを深める" };
			expect(await runtime.drive.step(signal)).toMatchObject({
				rested: true,
				independent: false,
			});
		}
		expect(calls).not.toContain("knowledge");
	} finally {
		await runtime.stop();
	}
});
