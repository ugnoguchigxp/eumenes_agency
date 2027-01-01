/**
 * The agenda agent's rules with a scripted model (spec 2026-11-08 §6): when it plans, researches
 * and speaks is decided by code, and the model is called only to plan and to write.
 */
import { describe, expect, test } from "bun:test";
import type { LlmPort, LlmRequest } from "../../src/index.ts";
import {
	asksQuestion,
	agendaReplyState,
	createAgendaAgent,
	REQUESTED_RESEARCH_TTL_MS,
	RESEARCH_TTL_MS,
	type AgendaDeps,
	type AgendaSnapshot,
	type CheckOutput,
	type ComposeOutput,
	type NoteRef,
	type PlanOutput,
} from "../../src/agenda/index.ts";

type Data = Record<string, unknown>;

type Kind = "plan" | "check" | "ask_check" | "compose";

type ComposeScript = Omit<ComposeOutput, "emotion" | "questions" | "choice"> &
	Partial<Pick<ComposeOutput, "emotion" | "questions" | "choice">>;

const withEmotion = (c: ComposeScript): ComposeOutput => ({
	...c,
	emotion: c.emotion ?? (c.utterance === null ? null : "🙂"),
	questions: c.questions ?? (c.utterance?.match(/[？?]/gu) ?? []).length,
	choice: c.choice ?? false,
});

/** Plans, checks and utterances by script; tells the calls apart by their instructions. */
const scripted = (s: {
	plan?: (d: Data, n: number) => PlanOutput;
	check?: (d: Data, n: number) => CheckOutput;
	/** Questions asked or answered already, by id (none unless the script says so). */
	repeats?: (d: Data, n: number) => Record<string, "asked" | "answered">;
	/** The feeling may be left out of a script (🙂 when speaking, none when declining). */
	compose?: (d: Data, n: number) => ComposeScript;
}) => {
	const calls: { kind: Kind; data: Data }[] = [];
	const llm: LlmPort = {
		complete<T>(req: LlmRequest<T>) {
			const kind: Kind = req.system.includes("この呼び出しは「計画」")
				? "plan"
				: req.system.includes("重複チェック")
					? "check"
					: req.system.includes("質問の聞き直しチェック")
						? "ask_check"
						: "compose";
			const data = JSON.parse(req.prompt) as Data;
			calls.push({ kind, data });
			const n = calls.filter((c) => c.kind === kind).length;
			const value =
				kind === "plan"
					? (s.plan?.(data, n) ?? { add: [], drop: [], focus: "" })
					: kind === "ask_check"
						? {
								verdicts: (data["candidates"] as { id: string }[]).map((c) => ({
									id: c.id,
									verdict: s.repeats?.(data, n)[c.id] ?? "new",
									reason: "test",
								})),
							}
						: kind === "check"
							? (s.check?.(data, n) ?? {
									verdict: "new",
									coveredBy: null,
									request: null,
									reason: "新しい",
								})
							: withEmotion(
									s.compose?.(data, n) ?? {
										utterance: `一言${n}`,
										decline: null,
									},
								);
			return Promise.resolve({
				value: req.schema.parse(
					kind === "compose" && (data["item"] as { report?: unknown }).report
						? {
								...value,
								reportRefs: [(data["item"] as { report: unknown }).report],
							}
						: value,
				),
				model: "scripted",
				inputTokens: 10,
				outputTokens: 10,
				cacheReadTokens: 0,
				latencyMs: 1,
			});
		},
	};
	return {
		llm,
		calls,
		count: (k: Kind) => calls.filter((c) => c.kind === k).length,
	};
};

const add = (
	kind: "ask" | "research" | "talk",
	text: string,
	refs: string[] = [],
	value = 3,
) => ({
	kind,
	text,
	refs,
	value,
	reason: "test",
	topic: "",
});
const plan = (...items: ReturnType<typeof add>[]): PlanOutput => ({
	add: items,
	drop: [],
	focus: "",
});
const idle = () => ({ busy: false });
const sig = () => new AbortController().signal;
const make = (deps: Partial<AgendaDeps> & Pick<AgendaDeps, "llm">) =>
	createAgendaAgent({ startedAt: 0, ...deps });

describe("agenda agent", () => {
	test("the host permits one eligible dig after adoption, without queuing a speculative one", async () => {
		const m = scripted({});
		const agent = make({ llm: m.llm });
		const wait = () => ({
			busy: false,
			allowDig: false,
			periodicPlanAt: 300000,
		});
		const go = () => ({ ...wait(), allowDig: true, periodicPlanAt: 1 });
		expect((await agent.step(0, wait, sig())).plan?.trigger).toBe("scheduled");
		expect(agent.view().planDue).toBe(false);
		expect(agent.nextAt(1, wait())).toBe(300000);
		expect(agent.nextPlanAt(1, wait())).toBe(300000);
		expect((await agent.step(1, wait, sig())).plan).toBeNull();
		expect(agent.nextAt(1, go())).toBe(1);
		expect((await agent.step(1, go, sig())).plan?.trigger).toBe("dig");
		expect(agent.view().planDue).toBe(false);
		expect((await agent.step(2, go, sig())).plan?.trigger).toBe("scheduled");
		expect((await agent.step(3, wait, sig())).plan).toBeNull();
		expect((await agent.step(300000, wait, sig())).plan?.trigger).toBe(
			"scheduled",
		);
		agent.infoChanged(300001);
		expect((await agent.step(300001, wait, sig())).plan?.trigger).toBe(
			"scheduled",
		);
		expect(m.count("plan")).toBe(5);
	});

	test("periodic planning is independent of a speech quiet and of one-off reviews", async () => {
		const m = scripted({ plan: () => plan() });
		const agent = make({ llm: m.llm });
		await agent.step(0, idle, sig());
		await agent.step(1, idle, sig());
		const tick = () => ({
			busy: false,
			periodicPlanAt: 300100,
			reviewAt: 250000,
		});
		expect(agent.nextAt(2, tick())).toBe(250000);
		expect(agent.nextPlanAt(2, { ...tick(), speechStopped: true })).toBe(
			300100,
		);
		expect(agent.nextPlanAt(2, { ...tick(), promisedOnly: true })).toBeNull();
		agent.setQuiet({ scope: "speech", at: 2, minutes: 20 });
		expect(agent.nextAt(3, tick())).toBe(300100);
		expect((await agent.step(300099, tick, sig())).plan).toBeNull();
		expect((await agent.step(300100, tick, sig())).plan?.trigger).toBe(
			"scheduled",
		);
		agent.setQuiet({ scope: "all", at: 300101, minutes: null });
		expect(agent.nextPlanAt(300102, tick())).toBeNull();
		expect((await agent.step(600100, tick, sig())).plan).toBeNull();
		expect(m.count("plan")).toBe(3);
	});

	test("a host review advances only the idle plan, with no new dig or persisted alarm", async () => {
		const m = scripted({ plan: () => plan() });
		const agent = make({ llm: m.llm });
		await agent.step(0, idle, sig());
		await agent.step(1, idle, sig());
		const review = () => ({ busy: false, reviewAt: 300001 });
		expect(agent.nextPlanAt(2)).toBe(3600001);
		expect(agent.nextPlanAt(2, review())).toBe(300001);
		expect(agent.nextAt(2, review())).toBe(300001);
		expect(agent.nextAt(2, { busy: false, reviewAt: 4000000 })).toBe(3600001);
		expect(agent.nextAt(2, { busy: false, reviewAt: NaN })).toBe(3600001);
		expect((await agent.step(300000, review, sig())).plan).toBeNull();
		for (const flag of ["busy", "promisedOnly", "speechStopped"]) {
			const host = () => ({ ...review(), [flag]: true });
			expect(agent.nextPlanAt(300001, host())).not.toBe(300001);
			expect((await agent.step(300001, host, sig())).plan).toBeNull();
		}
		expect((await agent.step(300001, review, sig())).plan?.trigger).toBe(
			"scheduled",
		);
		expect((await agent.step(300002, idle, sig())).plan).toBeNull();
		expect(agent.nextAt(300002)).toBe(3900001);
		expect(m.count("plan")).toBe(3);
	});

	test("cold start: plans at once and asks; with nothing left to say it digs once, then idles", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("ask", "最近ハマっていること")) : plan(),
		});
		const agent = make({ llm: m.llm });
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.added.map((a) => a.kind)).toEqual(["ask"]);
		expect(out.tickets).toMatchObject([{ kind: "speak", itemKind: "ask" }]);
		agent.recordDelivery({
			ticketId: out.tickets[0]!.id,
			at: 0,
			status: "succeeded",
		});
		// Nothing left to say: the next plan digs into an interest, at once.
		expect(agent.nextAt(1_000)).toBe(1_000);
		const dig = await agent.step(1_000, idle, sig());
		expect(dig.plan?.added).toEqual([]);
		expect(m.calls.at(-1)!.data["nothingToSay"]).toBe(true);
		// Nothing to dig into: it idles until something new comes (or the hour).
		expect(agent.nextAt(2_000)).toBe(1_000 + 3_600_000);
		const quiet = await agent.step(60_000, idle, sig());
		expect(quiet.plan).toBeNull();
		expect(quiet.compose).toBeNull();
		// The plan, the check of its new question, the utterance, the dig.
		expect(m.calls.map((c) => c.kind)).toEqual([
			"plan",
			"ask_check",
			"compose",
			"plan",
		]);
	});

	test("one research at a time; what the user asked for goes first", async () => {
		const m = scripted({
			plan: (d, n) => {
				const said = (d["conversation"] as { id: string }[])[0]!.id;
				return n === 1
					? plan(
							add("research", "A", [said], 5),
							add("research", "B", [said], 2),
						)
					: plan();
			},
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "辛いラーメンが好き", at: 0 });
		const first = await agent.step(0, idle, sig());
		const r1 = first.tickets.filter((t) => t.kind === "research");
		expect(r1.map((t) => t.kind === "research" && t.text)).toEqual(["A"]);
		agent.observe({ id: "r1", who: "reply", text: "いいですね。", at: 500 });
		agent.observe({ id: "u2", who: "user", text: "Cを調べて", at: 900 });
		const asked = agent.requestResearch({ text: "頼まれたC", at: 1_000 });
		expect("item" in asked && asked.queued).toBe(true);
		expect("item" in asked && asked.running).toBeUndefined();
		const busy = await agent.step(2_000, idle, sig());
		expect(busy.tickets.filter((t) => t.kind === "research")).toEqual([]);
		agent.researchReturned({
			ticketId: r1[0]!.id,
			at: 120_000,
			status: "succeeded",
			note: null,
		});
		const next = await agent.step(120_000, idle, sig());
		expect(next.tickets.find((t) => t.kind === "research")).toMatchObject({
			text: "頼まれたC",
			requested: true,
		});
	});

	test("live 2026-11-29: asked for what its own research is already on, nothing new starts and the running one is theirs", async () => {
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("research", "署名の章と執行", [
								(d["conversation"] as { id: string }[])[0]!.id,
							]),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "もっと詳しく調べて", at: 0 });
		agent.observe({
			id: "r1",
			who: "reply",
			text: "基準日はいつにしますか？",
			at: 100,
		});
		const out = await agent.step(200, idle, sig());
		const own = out.tickets.find((t) => t.kind === "research")!;
		expect(own).toMatchObject({ requested: false });
		agent.observe({ id: "u2", who: "user", text: "最新でいい", at: 300 });
		// Another wish after the answer, on other words: not the running one.
		agent.observe({ id: "u3", who: "user", text: "あと明日の天気も", at: 350 });
		const other = agent.requestResearch({ text: "明日の東京の天気", at: 360 });
		expect(other).toMatchObject({ queued: true });
		expect("item" in other && other.running).toBeUndefined();
		const asked = agent.requestResearch({
			text: "署名の章と執行の詳細",
			reuseRequestId: own.itemId,
			at: 400,
		});
		expect(asked).toMatchObject({ running: true, queued: false });
		expect("item" in asked && asked.item).toMatchObject({
			id: own.itemId,
			requested: true,
		});
		expect(
			agent.view().items.filter((i) => i.kind === "research"),
		).toHaveLength(2);
		expect(agent.view().researching).toMatchObject({
			id: own.itemId,
			requested: true,
		});
		// Its result is told as what they asked for, once.
		agent.researchReturned({
			ticketId: own.id,
			at: 120_000,
			status: "succeeded",
			note: {
				id: "n1",
				title: "章と執行",
				summary: "要約",
				at: 120_000,
				refs: ["u1"],
			},
		});
		const told = agent.view().items.filter((i) => i.kind === "talk");
		expect(told.map((i) => i.text)).toEqual([
			"頼まれた調べもの「章と執行」ができた",
		]);
	});

	test("words already answered are not what a new request rests on: other words of the user's start a new research", async () => {
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("research", "ラーメン", [
								(d["conversation"] as { id: string }[])[0]!.id,
							]),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "辛いラーメンが好き", at: 0 });
		agent.observe({ id: "r1", who: "reply", text: "いいですね。", at: 100 });
		await agent.step(200, idle, sig());
		agent.observe({
			id: "u2",
			who: "user",
			text: "明日の天気を調べて",
			at: 300,
		});
		const asked = agent.requestResearch({ text: "明日の天気", at: 400 });
		expect(asked).toMatchObject({ queued: true });
		expect("item" in asked && asked.running).toBeUndefined();
	});

	test("CLI 2026-11-10: what the user asked for is not dropped by the plan before the user speaks again", async () => {
		let asked = "";
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("research", "A", [
								(d["conversation"] as { id: string }[])[0]!.id,
							]),
						)
					: {
							add: [],
							drop: [{ id: asked, reason: "同じ調べものがもうある" }],
							focus: "",
						},
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "ゴジラ-0.0を見たい", at: 0 });
		await agent.step(0, idle, sig());
		agent.observe({ id: "r1", who: "reply", text: "いいですね。", at: 500 });
		agent.observe({
			id: "u1b",
			who: "user",
			text: "見どころも調べて",
			at: 900,
		});
		const r = agent.requestResearch({ text: "-0.0の見どころ", at: 1_000 });
		if (!("item" in r)) throw new Error("refused");
		asked = r.item.id;
		// The plan right after (the reply's exchange processed) may not drop it.
		agent.infoChanged(2_000);
		const out = await agent.step(2_000, idle, sig());
		expect(out.plan?.rejected).toContain(`drop:${asked}:promised`);
		expect(agent.view().items.find((i) => i.id === asked)?.status).toBe("open");
		// The user calls it off: then it may go.
		agent.observe({
			id: "u2",
			who: "user",
			text: "やっぱり-0.0の調べものはいいや",
			at: 30_000,
		});
		await agent.step(30_000, idle, sig());
		expect(agent.view().items.find((i) => i.id === asked)?.status).toBe(
			"dropped",
		);
	});

	test("CLI 2026-11-10: in a talk, nothing is drawn from the memory unless it ties into the talk", async () => {
		const m = scripted({
			plan: (d) => {
				const said = (d["conversation"] as { id: string }[]).at(-1)!.id;
				return plan(
					add("research", "Qwen4の発売日", ["memory:m1"], 5),
					add("research", "明日の天気", [said], 4),
					add("ask", "走るなら富士山を見に行く？", [said, "memory:m2"], 3),
					add("ask", "Qwen4は何に使う？", ["memory:m1"], 3),
				);
			},
		});
		const agent = make({
			llm: m.llm,
			known: () => [
				{ id: "m1", text: "Qwenの新作が気になっている" },
				{ id: "m2", text: "ジョギングで富士山を見るのが好き" },
			],
		});
		agent.observe({ id: "u1", who: "user", text: "明日は走ろうかな", at: 0 });
		const out = await agent.step(0, idle, sig());
		// What is drawn from the memory alone is not added; with something in common with the
		// talk (its words among the refs), it is.
		expect(out.plan?.rejected).toEqual(["research:off_topic", "ask:off_topic"]);
		expect(out.plan?.added.map((i) => i.text)).toEqual([
			"明日の天気",
			"走るなら富士山を見に行く？",
		]);
		expect(
			out.tickets.filter((t) => t.kind === "research").map((t) => t.text),
		).toEqual(["明日の天気"]);
	});

	test("review 2026-11-10: research held back in a talk wakes the agent at the talk's end, not at once", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(
							add("research", "A", ["memory:m1"], 5),
							add("research", "B", ["memory:m1"], 4),
						)
					: plan(),
		});
		const agent = make({
			llm: m.llm,
			known: () => [{ id: "m1", text: "Qwenの新作が気になっている" }],
		});
		const first = await agent.step(0, idle, sig());
		const a = first.tickets.find((t) => t.kind === "research")!;
		agent.observe({ id: "u1", who: "user", text: "雨だね", at: 10_000 });
		agent.researchReturned({
			ticketId: a.id,
			at: 20_000,
			status: "succeeded",
			note: null,
		});
		// Whatever is due now runs (the plan, a dig); then B waits for the talk to end.
		let t = 20_000;
		for (let k = 0; k < 5 && agent.nextAt(t)! <= t; k++)
			await agent.step(t, idle, sig());
		expect(agent.nextAt(t)).toBe(10_000 + 300_001);
		const later = await agent.step(10_000 + 300_001, idle, sig());
		expect(later.tickets.find((x) => x.kind === "research")).toMatchObject({
			text: "B",
		});
	});

	test("CLI 2026-11-10: the first words get no question drawn from the memory that does not tie in", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(
							add("ask", "ジョギング以外の休日の楽しみ", ["memory:m1"], 5),
							add("ask", "最近ハマっていること", [], 3),
						)
					: plan(),
		});
		const agent = make({
			llm: m.llm,
			known: () => [{ id: "m1", text: "毎朝ジョギングしている" }],
		});
		await agent.step(0, idle, sig());
		agent.observe({
			id: "u1",
			who: "user",
			text: "猫を飼ってるんですよ",
			at: 20_000,
		});
		// The memory's question is worth more, but has nothing in common with the cat: the general
		// one goes to the reply.
		const preview = agendaReplyState(
			{ agent, known: [], notes: [], clock: null, now: 20_000 },
			true,
		);
		expect(preview.state.askIfFits).toBe("最近ハマっていること");
		expect(agent.askForReply(20_000, { expected: "different" })).toBeNull();
		expect(
			agent.askForReply(20_000, { expected: preview.questionId })?.text,
		).toBe("最近ハマっていること");
	});

	test("review 2026-11-11: a line written beside a plan that drops its item is not said", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "店",
			summary: "A店",
			at: 0,
			refs: [],
		};
		let b = "";
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(add("talk", "店の話", ["note:n1"], 5))
					: {
							...plan(),
							drop: [{ id: b, reason: "相手がその話題を断った" }],
						},
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		agent.setQuiet({ scope: "speech", minutes: 1, at: 0 });
		await agent.step(0, idle, sig());
		b = agent.view().items[0]!.id;
		// The quiet ends: the plan reads it while the line is written beside it, and drops it.
		const out = await agent.step(60_000, idle, sig());
		expect(out.plan?.dropped).toEqual([b]);
		expect(out.tickets).toEqual([]);
		expect(agent.view().items.find((i) => i.id === b)?.status).toBe("dropped");
	});

	test("review 2026-11-11: the line held for the end of the gap is not said once the user speaks", async () => {
		let agent: ReturnType<typeof make> | null = null;
		// The host calls the step off when the user's line comes (agenda-session.ts).
		const off = new AbortController();
		const m = scripted({
			plan: (_d, n) => {
				if (n === 2) {
					agent!.observe({
						id: "u2",
						who: "user",
						text: "ところで",
						at: 15_000,
					});
					off.abort();
				}
				return n === 1 ? plan(add("ask", "Q1", ["u1"])) : plan();
			},
		});
		agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "こんにちは", at: 0 });
		agent.observe({ id: "r1", who: "reply", text: "どうも。", at: 0 });
		// Written at once, held until the user had fifteen seconds to respond to the reply.
		expect((await agent.step(0, idle, sig())).tickets).toEqual([]);
		expect(m.count("compose")).toBe(1);
		expect(agent.nextAt(1)).toBe(15_000);
		// When the gap ends, the user speaks while the step is out: the line is not said.
		agent.infoChanged(15_000);
		const out = await agent.step(15_000, idle, off.signal);
		expect(out.tickets.filter((t) => t.kind === "speak")).toEqual([]);
		expect(agent.view().items.find((i) => i.text === "Q1")?.status).toBe(
			"open",
		);
	});

	test("a refused start is tried again later", async () => {
		const m = scripted({
			plan: (d) =>
				plan(
					add("research", "A", [
						(d["conversation"] as { id: string }[])[0]!.id,
					]),
				),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "x", at: 0 });
		const out = await agent.step(0, idle, sig());
		const t = out.tickets.find((x) => x.kind === "research")!;
		agent.researchStarted(t.id, false, 0);
		expect(agent.view().researching).toBeNull();
		// Nothing to say meanwhile: it digs at once; its proposal is refused (researched already),
		// so it digs once more; then the retry of the research is next.
		expect(agent.nextAt(1)).toBe(1);
		await agent.step(1, idle, sig());
		expect(agent.nextAt(2)).toBe(2);
		await agent.step(2, idle, sig());
		expect(agent.nextAt(3)).toBe(10_000);
	});

	test("quiet for speech: nothing is said, research goes on, the end plans again", async () => {
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("research", "A", [
								(d["conversation"] as { id: string }[])[0]!.id,
							]),
							add("ask", "好きな食べ物"),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "30分話しかけないで", at: 0 });
		agent.setQuiet({ scope: "speech", minutes: 30, at: 0 });
		const out = await agent.step(0, idle, sig());
		expect(out.tickets.map((t) => t.kind)).toEqual(["research"]);
		expect(m.count("compose")).toBe(0);
		// A research not back in ten minutes is given up: the next one may start.
		expect(agent.nextAt(1_000)).toBe(600_000);
		await agent.step(600_000, idle, sig());
		expect(agent.view().researching).toBeNull();
		expect(agent.nextAt(600_001)).toBe(1_800_000);
		const after = await agent.step(1_800_000, idle, sig());
		expect(after.plan).not.toBeNull();
		expect(after.tickets.map((t) => t.kind)).toEqual(["speak"]);
	});

	test("quiet for speech ends when the user talks again: a declared bedtime is not a timer while the talk goes on", async () => {
		const m = scripted({
			plan: (_d, n) => (n === 2 ? plan(add("talk", "曲の話", ["u2"])) : plan()),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "そろそろ寝ようと思います",
			at: 0,
		});
		agent.setQuiet({ scope: "speech", minutes: 420, at: 0 });
		await agent.step(0, idle, sig());
		expect(agent.view().quiet.speechUntil).toBe(420 * 60_000);
		agent.observe({
			id: "u2",
			who: "user",
			text: "いや夜にリラックスできる曲を作ってほしくて",
			at: 30_000,
		});
		expect(agent.view().quiet.speechUntil).toBeNull();
		const out = await agent.step(30_000, idle, sig());
		expect(out.tickets.map((t) => t.kind)).toEqual(["speak"]);
	});

	test("quiet for speech: work goes on, it digs for when the user is back", async () => {
		const m = scripted({
			plan: (d) =>
				d["nothingToSay"]
					? plan(add("research", "モンハンの新作の噂", ["u1"]))
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "モンハン好き。おやすみ",
			at: 0,
		});
		agent.setQuiet({ scope: "speech", minutes: 420, at: 0 });
		// The plan on the user's words finds nothing; the next step digs.
		expect((await agent.step(0, idle, sig())).tickets).toEqual([]);
		expect(agent.nextAt(0)).toBe(0);
		const out = await agent.step(1, idle, sig());
		expect(out.tickets).toMatchObject([
			{ kind: "research", text: "モンハンの新作の噂" },
		]);
		expect(m.count("compose")).toBe(0);
		expect(
			m.calls.filter((c) => c.kind === "plan").at(-1)!.data["quiet"],
		).toMatchObject({ speechForSec: expect.any(Number) });
		// A pause stops the work too.
		const p = scripted({ plan: () => plan(add("research", "A", ["u1"])) });
		const paused = make({ llm: p.llm });
		paused.observe({
			id: "u1",
			who: "user",
			text: "探索を一時停止して",
			at: 0,
		});
		paused.setQuiet({ scope: "all", minutes: 30, at: 0 });
		expect((await paused.step(0, idle, sig())).tickets).toEqual([]);
		expect(p.calls.length).toBe(0);
	});

	test("a pause of everything stays when the user talks", async () => {
		const agent = make({ llm: scripted({}).llm });
		agent.setQuiet({ scope: "all", minutes: 30, at: 0 });
		agent.observe({ id: "u1", who: "user", text: "こんにちは", at: 1_000 });
		expect(agent.view().quiet.allUntil).toBe(1_800_000);
	});

	test("pause: no plan, no research, no speech until it ends", async () => {
		const m = scripted({});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "探索を一時停止して", at: 0 });
		agent.setQuiet({ scope: "all", minutes: 30, at: 0 });
		agent.infoChanged(0);
		const out = await agent.step(0, idle, sig());
		expect(out.plan).toBeNull();
		expect(agent.nextAt(0)).toBe(1_800_000);
		expect(m.calls.length).toBe(0);
		agent.requestResearch({ text: "A", at: 1 });
		expect((await agent.step(60_000, idle, sig())).tickets).toEqual([]);
		const resumed = await agent.step(1_800_000, idle, sig());
		expect(resumed.plan).not.toBeNull();
		expect(resumed.tickets.map((t) => t.kind)).toEqual(["research"]);
	});

	test("an own question: no second question before the answer; a new topic a minute after it", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "辛い店",
			summary: "A店",
			at: 0,
			refs: [],
		};
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(
							add("ask", "Q1", [], 5),
							add("ask", "Q2", [], 4),
							add("talk", "店の話", ["note:n1"], 1),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		const a = await agent.step(0, idle, sig());
		expect(a.tickets).toMatchObject([{ itemKind: "ask" }]);
		agent.recordDelivery({
			ticketId: a.tickets[0]!.id,
			at: 0,
			status: "succeeded",
		});
		// Never Q2 before the answer. The talk is a new topic: a minute after Q1 (user, 2026-11-11),
		// written ahead of its time and said when the minute is over.
		expect(agent.nextAt(1_000)).toBe(45_000);
		expect((await agent.step(45_000, idle, sig())).tickets).toEqual([]);
		expect(agent.nextAt(45_000)).toBe(60_000);
		const b = await agent.step(60_000, idle, sig());
		expect(b.tickets).toMatchObject([{ itemKind: "talk" }]);
		agent.recordDelivery({
			ticketId: b.tickets[0]!.id,
			at: 60_000,
			status: "succeeded",
		});
		agent.observe({ id: "u1", who: "user", text: "答え", at: 80_000 });
		// Answered. Q2 does not tie into the talk: it waits until the talk is over (meanwhile
		// the agent digs into the talk).
		const during = await agent.step(80_000, idle, sig());
		expect(during.tickets.filter((t) => t.kind === "speak")).toEqual([]);
		const c = await agent.step(380_001, idle, sig());
		expect(c.tickets).toMatchObject([{ itemKind: "ask" }]);
		expect(
			m.calls
				.filter((x) => x.kind === "compose")
				.map((x) => (x.data["item"] as { text: string }).text),
		).toEqual(["Q1", "店の話", "Q2"]);
	});

	test("a topic in between does not open the way to a second question", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "t",
			summary: "s",
			at: 0,
			refs: [],
		};
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(
							add("ask", "Q1", [], 5),
							add("talk", "話題", ["note:n1"], 4),
							add("ask", "Q2", [], 3),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		let now = 0;
		const kinds: string[] = [];
		for (let i = 0; i < 4; i++) {
			const at = agent.nextAt(now);
			if (at === null || at > 3_000_000) break;
			now = at;
			const out = await agent.step(now, idle, sig());
			for (const t of out.tickets)
				if (t.kind === "speak") {
					kinds.push(t.itemKind);
					agent.recordDelivery({
						ticketId: t.id,
						at: now,
						status: "succeeded",
					});
				}
		}
		expect(kinds).toEqual(["ask", "talk"]);
	});

	test("a reply that ended in a question: no question until the user answers", async () => {
		const m = scripted({
			plan: (_d, n) => (n === 1 ? plan(add("ask", "Q")) : plan()),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "辛いラーメンが好き", at: 0 });
		agent.observe({
			id: "r1",
			who: "reply",
			text: "いいですね。どんな味が好きですか？",
			at: 0,
		});
		const out = await agent.step(0, idle, sig());
		expect(out.tickets).toEqual([]);
		// Its question waits for the answer; with nothing else to say it digs (nothing here).
		expect(agent.nextAt(120_000)).toBe(120_000);
		await agent.step(120_000, idle, sig());
		expect(agent.nextAt(121_000)).toBe(120_000 + 3_600_000);
		agent.observe({ id: "u2", who: "user", text: "味噌かな", at: 130_000 });
		// Answered: something comes at once (the open question does not tie into the talk, so a
		// dig into the talk first).
		expect(agent.nextAt(130_000)).toBe(130_000);
	});

	test("a declined question goes; the other questions are not held back", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(add("ask", "Q1", [], 5), add("ask", "Q2", [], 4))
					: plan(),
			compose: () => ({
				utterance: null,
				decline: "疲れているので今は聞かない",
			}),
		});
		const agent = make({ llm: m.llm });
		await agent.step(0, idle, sig());
		expect(m.count("compose")).toBe(1);
		expect(agent.view().items.find((i) => i.text === "Q1")?.status).toBe(
			"dropped",
		);
		// Q2 comes at once.
		expect(agent.nextAt(1)).toBe(1);
		await agent.step(1, idle, sig());
		expect((m.calls.at(-1)!.data["item"] as { text: string }).text).toBe("Q2");
	});

	test("a result it did not ask for (research Eumenes ran for the user elsewhere) is received as a note", async () => {
		const notes: NoteRef[] = [];
		const m = scripted({
			plan: (d) =>
				(d["notes"] as unknown[]).length > 0
					? plan(add("talk", "届いた調べものの話", ["note:n1"], 4))
					: plan(),
		});
		const agent = make({ llm: m.llm, notes: () => notes });
		const first = await agent.step(0, idle, sig());
		expect(first.tickets).toEqual([]);
		// The host saved a research note and tells the agent something new came in.
		notes.push({
			id: "n1",
			title: "箱根・強羅の宿の候補",
			summary: "12月の土曜に空きのある宿が3件",
			at: 5_000,
			refs: [],
		});
		agent.infoChanged(5_000);
		const at = agent.nextAt(5_000);
		expect(at).not.toBeNull();
		const out = await agent.step(at!, idle, sig());
		expect(m.count("plan")).toBe(2);
		expect(out.tickets).toMatchObject([{ kind: "speak", itemKind: "talk" }]);
	});

	test("a topic that ends in a question waits for the answer before any question", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "t",
			summary: "s",
			at: 0,
			refs: [],
		};
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(add("talk", "話題", ["note:n1"], 5), add("ask", "Q", [], 4))
					: plan(),
			compose: (d) =>
				(d["item"] as { kind: string }).kind === "talk"
					? {
							utterance:
								"ご存じでしたか？ 新しくなったそうです。表示しましょうか？",
							decline: null,
						}
					: { utterance: "好きな食べ物は？", decline: null },
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		const out = await agent.step(0, idle, sig());
		expect(out.tickets).toMatchObject([{ itemKind: "talk" }]);
		agent.recordDelivery({
			ticketId: out.tickets[0]!.id,
			at: 0,
			status: "succeeded",
		});
		// The question waits for the answer; meanwhile it digs (nothing here), then idles.
		expect(agent.nextAt(1)).toBe(1);
		await agent.step(1, idle, sig());
		expect(agent.nextAt(2)).toBe(1 + 3_600_000);
		agent.observe({ id: "u1", who: "user", text: "うん、見せて", at: 30_000 });
		// Answered: something comes at once (a dig into the talk, as the open question does not
		// tie into it).
		expect(agent.nextAt(30_000)).toBe(30_000);
	});

	test("unanswered speech: topics from elsewhere come a minute apart", async () => {
		const m = scripted({
			plan: () =>
				plan(
					add("ask", "Q"),
					add("talk", "t1", ["note:n1"]),
					add("talk", "t2", ["note:n2"]),
				),
		});
		const notes: NoteRef[] = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({
			id: `n${k}`,
			title: `${k}`,
			summary: `${k}`,
			at: 0,
			refs: [],
		}));
		const agent = make({ llm: m.llm, notes: () => notes });
		let now = 0;
		const gaps: number[] = [];
		let last = 0;
		for (let i = 0; i < 12; i++) {
			const at = agent.nextAt(now);
			if (at === null || at > 7_200_000) break;
			now = at;
			const out = await agent.step(now, idle, sig());
			const t = out.tickets.find((x) => x.kind === "speak");
			if (!t) {
				now += 1_000;
				continue;
			}
			if (i > 0) gaps.push((now - last) / 1000);
			last = now;
			agent.recordDelivery({ ticketId: t.id, at: now, status: "succeeded" });
			agent.infoChanged(now);
		}
		// The question, then the topics: none ties into words of the user, so each is a new topic,
		// a minute after the last line (user, 2026-11-11: "別のトピックを振るなら1分ぐらい空けないと").
		expect(gaps.slice(0, 2)).toEqual([60, 60]);
		expect(agent.view().unanswered).toBeGreaterThanOrEqual(3);
	});

	test("after a reply that asked something, a line on the user's words waits a minute for the answer", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("talk", "続きの話", ["u1"], 5)) : plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "猫を飼ってる", at: 0 });
		agent.observe({
			id: "r1",
			who: "reply",
			text: "いいですね。何匹いますか？",
			at: 0,
		});
		expect((await agent.step(0, idle, sig())).tickets).toEqual([]);
		expect(agent.nextAt(1)).toBe(45_000);
		expect((await agent.step(45_000, idle, sig())).tickets).toEqual([]);
		const out = await agent.step(60_000, idle, sig());
		expect(out.tickets).toMatchObject([{ kind: "speak", itemKind: "talk" }]);
	});

	test("after the reply, a line on the user's words waits fifteen seconds for the user first", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("talk", "続きの話", ["u1"], 5)) : plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "猫を飼ってる", at: 0 });
		agent.observe({ id: "r1", who: "reply", text: "いいですね。", at: 0 });
		// Written at once, said when the user had fifteen seconds to respond (user, 2026-11-11).
		expect((await agent.step(0, idle, sig())).tickets).toEqual([]);
		expect(agent.nextAt(1)).toBe(15_000);
		expect((await agent.step(14_999, idle, sig())).tickets).toEqual([]);
		const out = await agent.step(15_000, idle, sig());
		expect(out.tickets).toMatchObject([{ kind: "speak", itemKind: "talk" }]);
	});

	test("a result the user waits for is said without the sentence said before, not held back for it", async () => {
		const note: NoteRef = {
			id: "n9",
			title: "Qwen4",
			summary: "未発表",
			at: 1,
			refs: ["u1"],
		};
		const m = scripted({
			compose: () => ({
				utterance:
					"調べものを始めました、数分でメモになります。Qwen4はまだ発表されていませんでした。",
				decline: null,
			}),
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		agent.observe({ id: "u1", who: "user", text: "Qwen4を調べて", at: 0 });
		agent.observe({
			id: "r1",
			who: "reply",
			text: "調べものを始めました、数分でメモになります。",
			at: 0,
		});
		agent.requestResearch({ text: "Qwen4", at: 0 });
		const out = await agent.step(0, idle, sig());
		const t = out.tickets.find((x) => x.kind === "research")!;
		agent.researchStarted(t.id, true, 0);
		agent.researchReturned({
			ticketId: t.id,
			at: 120_000,
			status: "succeeded",
			note,
		});
		const said = await agent.step(120_000, idle, sig());
		expect(said.tickets).toMatchObject([
			{
				kind: "speak",
				itemKind: "talk",
				utterance: "Qwen4はまだ発表されていませんでした。",
			},
		]);
	});

	test("requested research comes back as a talk that goes first", async () => {
		const note: NoteRef = {
			id: "n9",
			title: "京都の朝",
			summary: "朝は伏見稲荷",
			at: 1,
			refs: ["u1"],
		};
		const m = scripted({ plan: () => plan(add("ask", "Q", [], 5)) });
		const agent = make({ llm: m.llm, notes: () => [note] });
		agent.observe({ id: "u1", who: "user", text: "京都の朝を調べて", at: 0 });
		agent.observe({ id: "r1", who: "reply", text: "調べますね。", at: 0 });
		agent.requestResearch({ text: "京都の朝", at: 0 });
		const out = await agent.step(0, idle, sig());
		const t = out.tickets.find((x) => x.kind === "research")!;
		agent.researchReturned({
			ticketId: t.id,
			at: 120_000,
			status: "succeeded",
			note,
		});
		const next = await agent.step(120_000, idle, sig());
		expect(next.tickets).toMatchObject([
			{ kind: "speak", itemKind: "talk", noteId: "n9" },
		]);
	});

	test("a plan out while the user spoke is thrown away and made again", async () => {
		let speak: (() => void) | null = null;
		const m = scripted({
			plan: (_d, n) => {
				if (n === 1) speak?.();
				return plan(add("ask", `Q${n}`));
			},
		});
		const agent = make({ llm: m.llm });
		speak = () =>
			agent.observe({ id: "u1", who: "user", text: "それはもう答えた", at: 1 });
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.call.code).toBe("stale");
		expect(agent.view().items).toEqual([]);
		expect(agent.view().planDue).toBe(true);
		speak = null;
		const again = await agent.step(2, idle, sig());
		expect(again.plan?.added.map((a) => a.text)).toEqual(["Q2"]);
	});

	test("declined by the model: dropped at once; a repeat is never said", async () => {
		const m = scripted({
			plan: (_d, n) => (n === 1 ? plan(add("ask", "Q")) : plan()),
			compose: () => ({ utterance: null, decline: "今は合わない" }),
		});
		const agent = make({ llm: m.llm });
		const a = await agent.step(0, idle, sig());
		expect(a.compose?.declined).toBe("今は合わない");
		expect(agent.view().items[0]!.status).toBe("dropped");

		const r = scripted({
			plan: () => plan(add("ask", "別の問い", ["u1"])),
			compose: () => ({ utterance: "こんにちは。", decline: null }),
		});
		const b = make({ llm: r.llm });
		b.observe({ id: "u1", who: "user", text: "やあ", at: 0 });
		b.observe({ id: "r1", who: "reply", text: "こんにちは", at: 0 });
		const out = await b.step(200_000, idle, sig());
		expect(out.compose?.rejected).toEqual(["repeat"]);
		expect(out.tickets).toEqual([]);
	});

	test("research needs the user's words, the memory or a note; the agent's own words do not count", async () => {
		const m = scripted({
			plan: () =>
				plan(
					add("research", "返事の続き", ["r1"]),
					add("research", "記憶から", ["memory:m1"]),
				),
		});
		const agent = make({
			llm: m.llm,
			known: () => [{ id: "m1", text: "辛いもの好き" }],
		});
		agent.observe({ id: "r1", who: "reply", text: "辛いのいいですね", at: 0 });
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.rejected).toEqual(["research:needs_user_reason"]);
		expect(out.plan?.added.map((a) => a.text)).toEqual(["記憶から"]);
	});

	test("the same theme again: refused at the plan by its words, or by the check before it starts", async () => {
		const notes: NoteRef[] = [
			{
				id: "n1",
				title: "辛いラーメンの新作",
				summary: "最近話題の辛いラーメンの新作をまとめた",
				at: 0,
				refs: ["u1"],
			},
		];
		const m = scripted({
			plan: (d, n) => {
				const u = (d["conversation"] as { id: string }[])[0]!.id;
				return n === 1
					? plan(
							add(
								"research",
								"辛いラーメンの話題の新作を調べてまとめてほしい",
								[u],
							),
							add("research", "辛いもの好きに合うお店の探し方", [u]),
							add("research", "パクチー抜きで頼める辛い店", [u]),
						)
					: plan();
			},
			check: (d) =>
				(d["request"] as string).includes("探し方")
					? {
							verdict: "covered",
							coveredBy: "note:n1",
							request: null,
							reason: "n1 と同じ",
						}
					: {
							verdict: "partial",
							coveredBy: null,
							request: "パクチー抜きの注文ができる店の傾向だけ",
							reason: "一部は n1",
						},
		});
		const agent = make({ llm: m.llm, notes: () => notes });
		agent.observe({
			id: "u1",
			who: "user",
			text: "辛いのが好き、パクチーは苦手",
			at: 0,
		});
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.rejected).toEqual(["research:same_theme"]);
		// The first in line is covered by n1 and dropped; the next one starts narrowed.
		expect(out.check).toMatchObject({
			verdict: "covered",
			coveredBy: "note:n1",
		});
		expect(out.tickets).toEqual([]);
		const next = await agent.step(1, idle, sig());
		expect(next.check).toMatchObject({ verdict: "partial" });
		expect(next.tickets.find((t) => t.kind === "research")).toMatchObject({
			text: "パクチー抜きの注文ができる店の傾向だけ",
		});
	});

	test("Luna 2026-11-11: a research that ended today still refuses its theme; one from yesterday does not", async () => {
		const m = scripted({
			plan: (d, n) => {
				const u = (d["conversation"] as { id: string }[]).at(-1)!.id;
				return n === 1
					? plan(
							add("research", "辛いラーメンの話題の新作を調べてまとめる", [u]),
						)
					: plan(
							add(
								"research",
								"辛いラーメンの話題の新作を調べてまとめてほしい",
								[u],
							),
						);
			},
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "辛いのが好き", at: 0 });
		const first = await agent.step(0, idle, sig());
		const ticket = first.tickets.find((t) => t.kind === "research")!;
		// Came back with nothing to keep: no note, yet the same theme would bring the same back.
		agent.researchReturned({
			ticketId: ticket.id,
			at: 20_000,
			status: "succeeded",
			note: null,
		});
		agent.observe({ id: "u2", who: "user", text: "うん", at: 30_000 });
		const again = await agent.step(30_000, idle, sig());
		expect(again.plan?.rejected).toEqual(["research:same_theme"]);
		const day = 25 * 3_600_000;
		agent.observe({
			id: "u3",
			who: "user",
			text: "今日も辛いのがいい",
			at: day,
		});
		const later = await agent.step(day, idle, sig());
		expect(later.plan?.rejected).toEqual([]);
		expect(later.plan?.added.map((i) => i.kind)).toEqual(["research"]);
	});

	test("CLI 2026-11-11: the URL the user pasted goes to the researcher with the request", async () => {
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("research", "リンク先のリポジトリの構成を確認してまとめる", [
								(d["conversation"] as { id: string }[])[0]!.id,
							]),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "https://github.com/example/steer　これを始めました（https://example.com/a。）https://example.com/bを見て",
			at: 0,
		});
		const out = await agent.step(0, idle, sig());
		expect(out.tickets.find((t) => t.kind === "research")).toMatchObject({
			// URL characters only: the Japanese right after a URL is not part of it.
			text: "リンク先のリポジトリの構成を確認してまとめる\n相手が示したURL: https://github.com/example/steer https://example.com/a https://example.com/b",
		});
	});

	test("what the user asked for is not checked against the notes", async () => {
		const m = scripted({});
		const agent = make({
			llm: m.llm,
			notes: () => [{ id: "n1", title: "t", summary: "s", at: 0, refs: [] }],
		});
		agent.observe({ id: "u1", who: "user", text: "もう一度調べて", at: 0 });
		agent.requestResearch({ text: "同じこと", at: 0 });
		const out = await agent.step(0, () => ({ busy: true }), sig());
		expect(out.tickets.map((t) => t.kind)).toEqual(["research"]);
		expect(m.count("check")).toBe(0);
	});

	test("a sentence already said, inside a topic, is left out; the rest is said", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "t",
			summary: "s",
			at: 0,
			refs: ["u1"],
		};
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? {
							...plan({
								...add("talk", "話題", ["u2", "note:n1"]),
								topic: "動画生成AI",
							}),
							focus: "動画生成AI",
						}
					: plan(),
			compose: () => ({
				utterance:
					"ご存じでしたか？ メモがあります。動画生成AIは使ってみたことはありますか？",
				decline: null,
			}),
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		agent.observe({ id: "u1", who: "user", text: "AIの話", at: 0 });
		agent.observe({
			id: "r1",
			who: "reply",
			text: "いいですね。動画生成AIは使ってみたことはありますか？",
			at: 0,
		});
		agent.observe({ id: "u2", who: "user", text: "まだ", at: 10_000 });
		const out = await agent.step(30_000, idle, sig());
		expect(out.tickets).toMatchObject([
			{ kind: "speak", utterance: "ご存じでしたか？ メモがあります。" },
		]);
	});

	test("a dig whose every proposal was refused digs once more, shown what was refused and why", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "Oracleの経営陣",
			summary: "共同CEOの二人",
			at: 0,
			refs: [],
		};
		const m = scripted({
			plan: (_d, n) =>
				n === 2
					? plan(add("research", "Oracleの経営陣", ["u1"]))
					: n === 3
						? plan(
								add("research", "ラリー・エリソンの来歴", ["u1"]),
								add("talk", "経営陣の調査結果を共有", ["u1", "note:n1"]),
								add("ask", "最高経営責任者は誰が好きか", ["u1"]),
							)
						: plan(),
		});
		const agent = make({ llm: m.llm, notes: () => [note] });
		agent.observe({
			id: "u1",
			who: "user",
			text: "ラリー・エリソンが出ないのおかしくない？",
			at: 0,
		});
		await agent.step(0, idle, sig());
		// The dig proposes what a note has already: refused; it digs again at once.
		const first = await agent.step(1, idle, sig());
		expect(first.plan?.rejected).toEqual(["research:same_theme"]);
		const again = await agent.step(2, idle, sig());
		expect(
			m.calls.filter((c) => c.kind === "plan").at(-1)!.data["refusedLastDig"],
		).toEqual([
			{ kind: "research", text: "Oracleの経営陣", why: "same_theme" },
		]);
		expect(again.plan?.rejected).toEqual([
			"research:retry_no_research",
			"ask:retry_limit",
		]);
		expect(again.tickets).toMatchObject([{ kind: "speak", noteId: "n1" }]);
	});

	test.each([
		"share",
		"nothing",
		"no_reference",
		"expired_before",
		"expired_during",
	] as const)(
		"a check that covers the last dig proposal offers one bounded reconsideration (%s)",
		async (mode) => {
			const note: NoteRef = {
				id: "older",
				title: "砂利道を迂回する",
				summary: "北側の入口から入れる",
				at: 0,
				refs: ["u1"],
			};
			const available = [
				note,
				...Array.from({ length: 29 }, (_, i) => ({
					id: `newer${i}`,
					title: "図書館",
					summary: "開館時間",
					at: i + 1,
					refs: [],
				})),
			];
			let valid = true;
			const m = scripted({
				plan: (d, n) => {
					if (n === 2) return plan(add("research", "橋の通行規制", ["u1"]));
					if (!d.refusedLastDig || mode === "nothing") return plan();
					if (mode === "expired_during") valid = false;
					return plan(add("talk", "入口を知らせる", ["u1", "note:older"]));
				},
				check: () => ({
					verdict: "covered",
					coveredBy: mode === "no_reference" ? null : "note:older",
					request: null,
					reason: "同じ通行規制",
				}),
			});
			const agent = make({
				llm: m.llm,
				notes: () => available,
				isNoteCurrent: (n) => n.id !== "older" || valid,
			});
			agent.observe({
				id: "u1",
				who: "user",
				text: "週末に山を歩く予定",
				at: 0,
			});
			await agent.step(0, idle, sig());
			const first = await agent.step(1, idle, sig());
			expect(first.check?.verdict).toBe("covered");
			expect(first.tickets).toEqual([]);
			expect(agent.nextPlanAt(2, { busy: true })).toBeNull();
			expect(agent.nextPlanAt(2, idle())).toBe(2);
			if (mode === "expired_before") valid = false;
			const again = await agent.step(2, idle, sig());
			const input = m.calls.filter((c) => c.kind === "plan").at(-1)!.data;
			expect(input.refusedLastDig).toEqual([
				{ kind: "research", why: "covered" },
			]);
			expect(input.notes).toHaveLength(12);
			const expectedNote = mode !== "no_reference" && mode !== "expired_before";
			expect(input.coveredBy).toBe(expectedNote ? "note:older" : undefined);
			expect(
				(input.notes as { id: string }[]).some((n) => n.id === "note:older"),
			).toBe(expectedNote);
			if (mode === "share") {
				expect(again.tickets).toMatchObject([
					{ kind: "speak", noteId: "older" },
				]);
				agent.recordDelivery({
					ticketId: again.tickets[0]!.id,
					at: 2,
					status: "succeeded",
				});
			} else expect(again.tickets).toEqual([]);
			expect(again.plan?.trigger).toBe("reconsideration");
			await agent.step(3_599_999, idle, sig());
			expect(m.count("plan")).toBe(3);
			const later = await agent.step(3_600_003, idle, sig());
			expect(later.plan?.trigger).toBe("scheduled");
			expect(m.count("check")).toBe(1);
		},
	);

	test.each(["user", "update", "stop"] as const)(
		"the pending reconsideration cannot cross an interruption (%s)",
		async (interrupt) => {
			const m = scripted({
				plan: (_d, n) =>
					n === 2 ? plan(add("research", "橋の通行規制", ["u1"])) : plan(),
				check: () => ({
					verdict: "covered",
					coveredBy: "note:n1",
					request: null,
					reason: "same",
				}),
			});
			const agent = make({
				llm: m.llm,
				notes: () => [
					{ id: "n1", title: "散歩道", summary: "北側の入口", at: 0, refs: [] },
				],
			});
			agent.observe({ id: "u1", who: "user", text: "散歩に行く", at: 0 });
			await agent.step(0, idle, sig());
			await agent.step(1, idle, sig());
			if (interrupt === "user")
				agent.observe({ id: "u2", who: "user", text: "今日は家にいる", at: 2 });
			if (interrupt === "update") agent.infoChanged(2);
			if (interrupt === "stop") agent.setStopped(true);
			const out = await agent.step(2, idle, sig());
			expect(out.tickets).toEqual([]);
			expect(out.plan?.trigger ?? null).toBe(
				interrupt === "stop" ? null : "scheduled",
			);
		},
	);

	test("research it started from the user's words is talked about when it comes back, without the plan", async () => {
		const notesNow: NoteRef[] = [];
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("research", "Cranberriesの代表曲", ["u1"])) : plan(),
		});
		const agent = make({ llm: m.llm, notes: () => notesNow });
		agent.observe({
			id: "u1",
			who: "user",
			text: "Cranberriesみたいな女性の声が好き",
			at: 0,
		});
		const out = await agent.step(0, idle, sig());
		const t = out.tickets.find((x) => x.kind === "research")!;
		agent.researchStarted(t.id, true, 0);
		const note: NoteRef = {
			id: "n1",
			title: "Cranberriesの代表曲",
			summary: "Linger、Dreams",
			at: 60_000,
			refs: ["u1"],
		};
		notesNow.push(note);
		agent.researchReturned({
			ticketId: t.id,
			at: 60_000,
			status: "succeeded",
			note,
		});
		// The plan adds nothing; the result is said anyway, as part of the talk.
		const said = await agent.step(60_000, idle, sig());
		expect(said.tickets).toMatchObject([
			{ kind: "speak", itemKind: "talk", noteId: "n1" },
		]);
	});

	test("work the user said yes to goes to the toolchain found for it, unchecked against notes, and is reported", async () => {
		const notesNow: NoteRef[] = [
			{
				id: "n1",
				title: "七里ヶ浜の朝",
				summary: "江の島と富士",
				at: 0,
				refs: [],
			},
		];
		const m = scripted({});
		const agent = make({ llm: m.llm, notes: () => notesNow });
		agent.observe({ id: "u1", who: "user", text: "いいね、作ってみて", at: 0 });
		agent.observe({ id: "r1", who: "reply", text: "作り始めました。", at: 0 });
		const r = agent.requestResearch({
			text: "七里ヶ浜の朝を北斎風の絵にする",
			at: 0,
			delegatedTo: "mock.paint",
		});
		expect("item" in r && r.item.delegatedTo).toBe("mock.paint");
		const out = await agent.step(0, idle, sig());
		// No theme check (the work is no research), and the toolchain goes with the ticket.
		expect(m.count("check")).toBe(0);
		const t = out.tickets.find((x) => x.kind === "research")!;
		expect(t).toMatchObject({
			kind: "research",
			delegatedTo: "mock.paint",
			requested: true,
		});
		agent.researchStarted(t.id, true, 0);
		const work: NoteRef = {
			id: "n2",
			title: "七里ヶ浜の朝（北斎風）",
			summary: "波と江の島と富士",
			at: 120_000,
			refs: [],
		};
		notesNow.push(work);
		agent.researchReturned({
			ticketId: t.id,
			at: 120_000,
			status: "succeeded",
			note: work,
		});
		expect(
			agent.view().items.find((i) => i.kind === "talk" && i.noteId === "n2")
				?.text,
		).toBe(
			"頼まれた「七里ヶ浜の朝を北斎風の絵にする」を担当（mock.paint）が終えた（メモ 七里ヶ浜の朝（北斎風））",
		);
	});

	test("the plan knows a toolchain only once the reply found one: it sees what was found, for what", async () => {
		const m = scripted({});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "ジョギングの記録、毎回メモするの面倒なんだよね",
			at: 0,
		});
		agent.observe({
			id: "r1",
			who: "reply",
			text: "記録を手伝える担当がいます。作ってみましょうか？",
			at: 0,
			calls: [
				{
					name: "find_toolchain",
					arguments: JSON.stringify({ query: "ジョギングの記録アプリを作る" }),
					content: JSON.stringify({
						candidates: [
							{
								toolchain: "mock.run",
								description:
									"「ジョギングの記録アプリを作る」を引き受ける担当（mock）",
							},
						],
					}),
				},
				{ name: "read_note", arguments: "{}", content: "not a catalog" },
			],
		});
		await agent.step(0, idle, sig());
		expect(
			m.calls.find((c) => c.kind === "plan")!.data["toolchainsFound"],
		).toEqual([
			{
				toolchain: "mock.run",
				description: "「ジョギングの記録アプリを作る」を引き受ける担当（mock）",
				query: "ジョギングの記録アプリを作る",
			},
		]);
	});

	test("a topic without a note: the agent's own thought on what the user talks about", async () => {
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("talk", "宙に浮いた話"),
							add("talk", "ベゾスはPrinceton出身で中退組ではない", [
								(d["conversation"] as { id: string }[]).at(-1)!.id,
							]),
						)
					: plan(),
			compose: () => ({
				utterance: "ちなみに、ベゾスは中退せずにPrincetonを卒業しています。",
				decline: null,
			}),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "中退した起業家って多いね",
			at: 0,
		});
		const out = await agent.step(0, idle, sig());
		// Resting on nothing it is refused; on the user's words it is said, with no note.
		expect(out.plan?.rejected).toEqual(["talk:needs_one_note"]);
		expect(out.tickets).toMatchObject([
			{ kind: "speak", itemKind: "talk", noteId: null },
		]);
	});

	test("research the reply said it would do: checked, reported when ready", async () => {
		const note: NoteRef = {
			id: "n2",
			title: "京都の天気",
			summary: "朝は冷える",
			at: 1,
			refs: ["u1"],
		};
		const m = scripted({});
		const agent = make({
			llm: m.llm,
			notes: () => [
				{ id: "n1", title: "京都", summary: "京都の回り方", at: 0, refs: [] },
				note,
			],
		});
		agent.observe({ id: "u1", who: "user", text: "おはよう", at: 0 });
		agent.requestResearch({
			text: "今日の京都の天気",
			at: 0,
			requested: false,
		});
		const out = await agent.step(0, () => ({ busy: true }), sig());
		const t = out.tickets.find((x) => x.kind === "research")!;
		expect(m.count("check")).toBe(1);
		agent.researchReturned({
			ticketId: t.id,
			at: 120_000,
			status: "succeeded",
			note,
		});
		const talk = agent.view().items.find((i) => i.kind === "talk")!;
		expect(talk).toMatchObject({
			promised: true,
			requested: false,
			noteId: "n2",
		});
		expect(
			agent.view().items.find((i) => i.kind === "research")!.resultNoteId,
		).toBe("n2");
	});

	test("a new angle on a theme researched already goes on to the check, not refused by shared words", async () => {
		const excitement =
			"牛乳（ホットミルク1杯）に、興奮や覚醒につながる成分（チラミン、フェニルアラニン、カフェインなど）がどれだけ含まれるかを確かめ、寝る前に飲んで眠りを妨げるかを結論にしてほしい。";
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("research", excitement, ["u1"])) : plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u0",
			who: "user",
			text: "グリシンは入ってないの？ミルク",
			at: 0,
		});
		expect(
			agent.requestResearch({
				text: "牛乳（ホットミルク1杯）に含まれるグリシンの量と、寝る前のグリシン摂取の睡眠への効果に関する研究的根拠を確かめ、効果があるかを結論にしてほしい。",
				at: 0,
				requested: true,
			}),
		).toHaveProperty("item");
		agent.observe({
			id: "u1",
			who: "user",
			text: "逆に興奮に繋がる成分入ってないのミルク",
			at: 0,
		});
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.rejected).toEqual([]);
		expect(out.plan?.added.map((a) => a.text)).toEqual([excitement]);
	});

	test("research the reply promised, already in a note: the promise is kept with that note", async () => {
		const m = scripted({
			check: () => ({
				verdict: "covered",
				coveredBy: "note:n1",
				request: null,
				reason: "n1 にある",
			}),
		});
		const agent = make({
			llm: m.llm,
			notes: () => [
				{
					id: "n1",
					title: "京都の回り方",
					summary: "早朝に回る",
					at: 0,
					refs: [],
				},
			],
		});
		agent.observe({ id: "u1", who: "user", text: "おはよう", at: 0 });
		agent.requestResearch({
			text: "京都の回り方をもう一度",
			at: 0,
			requested: false,
		});
		const out = await agent.step(0, () => ({ busy: true }), sig());
		expect(out.tickets).toEqual([]);
		expect(agent.view().items.find((i) => i.kind === "talk")).toMatchObject({
			promised: true,
			noteId: "n1",
			status: "open",
		});
	});

	test("review: news while a plan is out (a note, a memory change) is planned on right after", async () => {
		let agent: ReturnType<typeof make> | null = null;
		const m = scripted({
			plan: (_d, n) => {
				if (n === 1) agent!.infoChanged(5);
				return plan();
			},
		});
		agent = make({ llm: m.llm });
		await agent.step(0, idle, sig());
		expect(agent.view().planDue).toBe(true);
		// No wait: the news is planned on right after the plan that was out.
		expect(agent.nextAt(10)).toBe(10);
		await agent.step(10, idle, sig());
		expect(m.count("plan")).toBe(2);
		// That plan was for the news; with nothing left to say, the next one digs.
		expect(
			m.calls.filter((c) => c.kind === "plan")[1]!.data["nothingToSay"],
		).toBe(undefined);
		expect(agent.view().planDue).toBe(true);
	});

	test("with nothing left to say it digs into an interest; while that runs no other dig; an empty dig waits for news", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "辛さの種類",
			summary: "唐辛子・花椒",
			at: 120_000,
			refs: [],
		};
		const notesNow: NoteRef[] = [];
		const m = scripted({
			plan: (d, n) =>
				n === 2 && d["nothingToSay"]
					? plan(add("research", "辛いラーメンの辛さの種類", ["memory:m1"]))
					: plan(),
		});
		const agent = make({
			llm: m.llm,
			known: () => [{ id: "m1", text: "辛いラーメンが好き" }],
			notes: () => notesNow,
		});
		await agent.step(0, idle, sig());
		// Nothing to say: the next plan digs, and asks for research on the user's interest.
		const dig = await agent.step(1, idle, sig());
		expect(
			m.calls.filter((c) => c.kind === "plan")[1]!.data["nothingToSay"],
		).toBe(true);
		const t = dig.tickets.find((x) => x.kind === "research")!;
		expect(t.text).toBe("辛いラーメンの辛さの種類");
		agent.researchStarted(t.id, true, 1);
		// While it runs, no other dig.
		await agent.step(2, idle, sig());
		expect(m.count("plan")).toBe(2);
		notesNow.push(note);
		agent.researchReturned({
			ticketId: t.id,
			at: 120_000,
			status: "succeeded",
			note,
		});
		// The result is planned on; then, with nothing to say, a dig that finds nothing.
		await agent.step(120_000, idle, sig());
		await agent.step(120_001, idle, sig());
		expect(
			m.calls.filter((c) => c.kind === "plan")[3]!.data["nothingToSay"],
		).toBe(true);
		// Empty: no further dig until something new.
		expect(agent.nextAt(120_002)).toBe(120_001 + 3_600_000);
		agent.infoChanged(130_000);
		expect(agent.nextAt(130_000)).toBe(130_000);
	});

	test("review: stopped while the plan or the check is out, nothing starts", async () => {
		let agent: ReturnType<typeof make> | null = null;
		const m = scripted({
			plan: (d) => {
				agent!.setStopped(true);
				return plan(
					add("research", "A", [
						(d["conversation"] as { id: string }[])[0]!.id,
					]),
				);
			},
		});
		agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "x", at: 0 });
		const out = await agent.step(0, idle, sig());
		expect(out.tickets).toEqual([]);

		const notes: NoteRef[] = [
			{ id: "n1", title: "別", summary: "別の話", at: 0, refs: [] },
		];
		let b: ReturnType<typeof make> | null = null;
		const k = scripted({
			plan: (d) =>
				plan(
					add("research", "B", [
						(d["conversation"] as { id: string }[])[0]!.id,
					]),
				),
			check: () => {
				b!.forget(["u1"]);
				return { verdict: "new", coveredBy: null, request: null, reason: "" };
			},
		});
		b = make({ llm: k.llm, notes: () => notes });
		b.observe({ id: "u1", who: "user", text: "y", at: 0 });
		const out2 = await b.step(0, idle, sig());
		expect(out2.tickets).toEqual([]);
		expect(b.view().researching).toBeNull();
	});

	test("review: zero minutes ends every quiet period, whichever scope", () => {
		const agent = make({ llm: scripted({}).llm });
		agent.setQuiet({ scope: "speech", minutes: 480, at: 0 });
		agent.setQuiet({ scope: "all", minutes: 30, at: 0 });
		expect(agent.setQuiet({ scope: "all", minutes: 0, at: 1 })).toEqual({
			speechUntil: null,
			allUntil: null,
		});
		expect(agent.view().planDue).toBe(true);
	});

	test("with no answer it goes on at the set pace while it has something to say", async () => {
		const notes: NoteRef[] = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({
			id: `n${k}`,
			title: `${k}`,
			summary: `${k}`,
			at: 0,
			refs: [],
		}));
		// Each plan brings two more topics, so there is always something to say.
		const m = scripted({
			plan: (_d, n) =>
				plan(
					...notes
						.slice(2 * n - 2, 2 * n)
						.map((x) => add("talk", `t${x.id}`, [`note:${x.id}`])),
				),
		});
		const agent = make({
			llm: m.llm,
			notes: () => notes,
			speechIntervalSec: 60,
		});
		let now = 0;
		const at: number[] = [];
		for (let i = 0; i < 12; i++) {
			const next = agent.nextAt(now);
			if (next === null || next >= 3_400_000) break;
			now = next;
			for (const t of (await agent.step(now, idle, sig())).tickets)
				if (t.kind === "speak") {
					at.push(now / 1000);
					agent.recordDelivery({
						ticketId: t.id,
						at: now,
						status: "succeeded",
					});
					agent.infoChanged(now);
				}
		}
		// Every minute (the 60 s setting), never slower for want of an answer, never held.
		expect(at.slice(0, 4)).toEqual([0, 60, 120, 180]);
	});

	test("a note the reply read or showed is not brought up again as a topic", async () => {
		const note: NoteRef = {
			id: "n1",
			title: "t",
			summary: "s",
			at: 0,
			refs: [],
		};
		const m = scripted({ plan: () => plan(add("talk", "話題", ["note:n1"])) });
		const agent = make({ llm: m.llm, notes: () => [note] });
		agent.noteUsed("n1", 0);
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.rejected).toEqual(["talk:note_already_talked"]);
		expect(out.tickets).toEqual([]);
	});

	test("speech carries the feeling it is said with", async () => {
		const m = scripted({
			plan: (_d, n) => (n === 1 ? plan(add("ask", "Q")) : plan()),
			compose: () => ({
				utterance: "最近ハマっていることは？",
				emotion: "🤔",
				decline: null,
			}),
		});
		const out = await make({ llm: m.llm }).step(0, idle, sig());
		expect(out.tickets).toMatchObject([{ kind: "speak", emotion: "🤔" }]);
	});

	test("a question that makes the user pick one of two is never said: as its writer accounts for it", async () => {
		const m = scripted({
			plan: (_d, n) => (n === 1 ? plan(add("ask", "過ごし方")) : plan()),
			compose: () => ({
				utterance: "温泉と観光、どちらに時間を使いたいですか？",
				decline: null,
				choice: true,
			}),
		});
		const agent = make({ llm: m.llm });
		const out = await agent.step(0, idle, sig());
		expect(out.compose?.rejected).toEqual(["either_or"]);
		expect(out.tickets).toEqual([]);
	});

	test("words alone make no either-or or second question (review 2026-11-10 evening 3.1)", async () => {
		const asks = [
			"ご出身はどちらですか？",
			"週末はどちらへ出かけることが多いですか？",
			"そのあと、どうなりましたか？",
			"お仕事のあと、よく寄るお店はありますか？",
		];
		for (const a of asks) {
			const m = scripted({
				plan: (_d, n) => (n === 1 ? plan(add("ask", a)) : plan()),
				compose: () => ({ utterance: a, decline: null }),
			});
			const out = await make({ llm: m.llm }).step(0, idle, sig());
			expect([a, out.compose?.rejected]).toEqual([a, []]);
			expect(out.tickets).toMatchObject([{ kind: "speak", utterance: a }]);
		}
	});

	test("a question asked or answered already, in meaning, is not asked: checked when planned and right before", async () => {
		const byText = (d: Data, verdicts: Record<string, "asked" | "answered">) =>
			Object.fromEntries(
				(d["candidates"] as { id: string; text: string }[]).flatMap((c) =>
					verdicts[c.text] ? [[c.id, verdicts[c.text]!]] : [],
				),
			);
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(
							add("ask", "最近楽しみにしていること", [], 5),
							add("ask", "夢中になっていること", [], 4),
						)
					: n === 2
						? plan(add("ask", "うなぎの好きな食べ方", [], 3))
						: plan(),
			// When planned: the second is the same kind of question as the first. Right before the
			// third is asked: the user has talked about it meanwhile.
			repeats: (d, n) =>
				n === 1
					? byText(d, { 夢中になっていること: "asked" })
					: n === 3
						? byText(d, { うなぎの好きな食べ方: "answered" })
						: {},
		});
		const agent = make({ llm: m.llm });
		const first = await agent.step(0, idle, sig());
		expect(first.repeats).toMatchObject([
			{ text: "夢中になっていること", verdict: "asked" },
		]);
		expect(first.tickets).toMatchObject([{ itemKind: "ask" }]);
		agent.recordDelivery({
			ticketId: first.tickets[0]!.id,
			at: 0,
			status: "succeeded",
		});
		// Nothing left: the dig adds a question; it passes, and waits for the shortest gap.
		const dig = await agent.step(1_000, idle, sig());
		expect(dig.plan?.added.map((i) => i.text)).toEqual([
			"うなぎの好きな食べ方",
		]);
		expect(dig.repeats).toEqual([]);
		agent.observe({
			id: "u1",
			who: "user",
			text: "うなぎは蒲焼きでしか食べない",
			at: 5_000,
		});
		// Once the talk is over the held question comes up; right before, it is checked again.
		const second = await agent.step(400_000, idle, sig());
		expect(second.repeats).toMatchObject([
			{ text: "うなぎの好きな食べ方", verdict: "answered" },
		]);
		expect(second.tickets.filter((t) => t.kind === "speak")).toEqual([]);
	});

	test("in a talk, what ties into it goes first; a general question waits until the talk is over", async () => {
		const m = scripted({
			plan: (d, n) =>
				n === 1
					? plan(
							add("ask", "苦手なこと", [], 5),
							add(
								"ask",
								"そのPCの用途",
								[(d["conversation"] as { id: string }[]).at(-1)!.id],
								3,
							),
						)
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "AI MAX 395 128GBを持ってます",
			at: 0,
		});
		agent.observe({ id: "r1", who: "reply", text: "いい環境ですね。", at: 0 });
		const first = await agent.step(20_000, idle, sig());
		// The question that ties into the talk goes first, though it is worth less.
		expect(first.tickets).toMatchObject([{ itemKind: "ask" }]);
		expect((m.calls.at(-1)!.data["item"] as { text: string }).text).toBe(
			"そのPCの用途",
		);
		agent.recordDelivery({
			ticketId: first.tickets[0]!.id,
			at: 20_000,
			status: "succeeded",
		});
		agent.observe({ id: "u2", who: "user", text: "推論用です", at: 40_000 });
		// The general one does not tie into the talk: the reply is not offered it.
		expect(agent.askForReply(40_000)).toBeNull();
		agent.observe({ id: "r2", who: "reply", text: "なるほど。", at: 40_000 });
		// Nothing that ties in: it digs into the talk at once. Finding nothing does not bring the
		// general question in: it stays unsaid while the talk goes on.
		expect(agent.nextAt(50_000)).toBe(50_000);
		const dig = await agent.step(50_000, idle, sig());
		expect(
			m.calls.filter((c) => c.kind === "plan").at(-1)!.data["nothingToSay"],
		).toBe(true);
		expect(dig.tickets.filter((t) => t.kind === "speak")).toEqual([]);
		// Once the talk is over, it may come.
		const later = await agent.step(340_001, idle, sig());
		expect(later.tickets).toMatchObject([{ itemKind: "ask" }]);
		expect((m.calls.at(-1)!.data["item"] as { text: string }).text).toBe(
			"苦手なこと",
		);
	});

	test("a reply that leaves the offered question out: it stays open", async () => {
		const m = scripted({
			plan: (_d, n) => ({
				...plan(
					...(n === 1 ? [{ ...add("ask", "用途", ["u1"]), topic: "PC" }] : []),
				),
				focus: "PC",
			}),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "PCを買った", at: 0 });
		agent.observe({ id: "r1", who: "reply", text: "いいですね。", at: 0 });
		await agent.step(0, idle, sig());
		agent.observe({ id: "u2", who: "user", text: "速い", at: 5_000 });
		agent.infoChanged(5_000);
		await agent.step(5_000, idle, sig());
		expect(agent.askForReply(5_000)?.text).toBe("用途");
		agent.observe({
			id: "r2",
			who: "reply",
			text: "よかったですね。",
			at: 5_000,
		});
		expect(agent.view().items[0]?.status).toBe("open");
	});

	test("the first words in a while may get a general question in the reply; none in a quiet period", async () => {
		const m = scripted({
			plan: () => plan(add("ask", "苦手なこと", [], 5)),
		});
		const agent = make({ llm: m.llm });
		// It spoke a moment ago (the shortest gap holds its own speech); then the user is back.
		agent.observe({ id: "r0", who: "reply", text: "こんばんは。", at: 0 });
		agent.observe({ id: "u1", who: "user", text: "ただいま", at: 0 });
		const out = await agent.step(0, idle, sig());
		expect(out.tickets).toEqual([]);
		expect(agent.askForReply(0)?.text).toBe("苦手なこと");
		agent.setQuiet({ scope: "speech", minutes: 30, at: 0 });
		expect(agent.askForReply(0)).toBeNull();
	});

	test("the user's no to an offer: nothing is held back, and the plan reads it in the conversation", async () => {
		const notesNow: NoteRef[] = [
			{ id: "n1", title: "辛い店", summary: "A店", at: 0, refs: [] },
			{ id: "n2", title: "家ラーメン", summary: "B", at: 0, refs: [] },
		];
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(
							add("talk", "店の話", ["note:n1"], 5),
							add("talk", "家の話", ["note:n2"], 4),
							add("ask", "Q", [], 3),
						)
					: plan(),
			compose: (_d, n) => ({
				utterance: `話${n}があります。表示しましょうか？`,
				decline: null,
			}),
		});
		const agent = make({ llm: m.llm, notes: () => notesNow });
		const a = await agent.step(0, idle, sig());
		agent.recordDelivery({
			ticketId: a.tickets[0]!.id,
			at: 0,
			status: "succeeded",
		});
		agent.observe({
			id: "u1",
			who: "user",
			text: "見なくていいです",
			at: 20_000,
		});
		// Nothing is held back for the no: something comes at once (a dig into the talk).
		expect(agent.nextAt(20_000)).toBe(20_000);
		agent.infoChanged(20_000);
		await agent.step(20_000, idle, sig());
		// No list of ways to say no: the plan reads the offer and the answer in the conversation.
		const data = m.calls.filter((c) => c.kind === "plan").at(-1)!.data;
		expect(data["declinedByUser"]).toBeUndefined();
		expect(
			(data["conversation"] as { text: string }[]).map((x) => x.text).slice(-2),
		).toEqual(["話1があります。表示しましょうか？", "見なくていいです"]);
	});

	test("a question about a talk that is over is not asked on its own", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1
					? plan(add("ask", "深掘り", ["u1"], 5), add("ask", "一般", [], 3))
					: plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "モンハンにハマってる",
			at: 0,
		});
		agent.observe({ id: "r1", who: "reply", text: "いいですね。", at: 0 });
		agent.setQuiet({ scope: "speech", minutes: 6, at: 0 });
		await agent.step(0, idle, sig());
		// Past five minutes the talk is over: the general question goes, the other is dropped.
		const out = await agent.step(360_000, idle, sig());
		expect(out.tickets).toMatchObject([{ itemKind: "ask" }]);
		expect((m.calls.at(-1)!.data["item"] as { text: string }).text).toBe(
			"一般",
		);
		expect(agent.view().items.find((i) => i.text === "深掘り")?.status).toBe(
			"dropped",
		);
	});

	test("questions closed with 。 are questions too", async () => {
		const m = scripted({
			plan: (_d, n) => ({
				...plan(
					...(n === 1
						? [{ ...add("ask", "道具", ["u1"]), topic: "キャンプ" }]
						: []),
				),
				focus: "キャンプ",
			}),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "キャンプに行った", at: 0 });
		agent.observe({
			id: "r1",
			who: "reply",
			text: "いいですね。次に出かける予定はありますか。",
			at: 0,
		});
		// The reply asked: its own question waits for the answer.
		expect((await agent.step(0, idle, sig())).tickets).toEqual([]);
		// The answer to it gets no question back, as with "？"; the question stays open.
		agent.observe({ id: "u2", who: "user", text: "来月かな", at: 10_000 });
		expect(agent.askForReply(10_000)).toBeNull();
		agent.observe({
			id: "r2",
			who: "reply",
			text: "楽しみですね。",
			at: 10_000,
		});
		// The plan reads the exchange: the talk is still on camping.
		agent.infoChanged(10_000);
		await agent.step(10_000, idle, sig());
		agent.observe({ id: "u3", who: "user", text: "うん", at: 20_000 });
		agent.infoChanged(20_000);
		await agent.step(20_000, idle, sig());
		expect(agent.askForReply(20_000)?.text).toBe("道具");
	});

	test("the latest topic takes speech priority and registered goals guide the next idle plan", async () => {
		const goal = { ref: "g1", text: "学習支援を改善する", state: "waiting" };
		const m = scripted({
			plan: (_d, n) => {
				if (n === 1)
					return {
						...plan(
							{
								...add("talk", "つまずきを伝える方法", ["u1"], 5),
								topic: "学習支援",
							},
							{ ...add("ask", "先生への伝え方", ["u1"], 5), topic: "学習支援" },
						),
						focus: "学習支援",
					};
				if (n === 2)
					return {
						...plan({
							...add("talk", "振り向く動きが場面を切り替える", ["u2"]),
							topic: "石畳",
						}),
						focus: "石畳",
					};
				return plan();
			},
			compose: (d) => ({
				utterance: (d["item"] as { text: string }).text,
				decline: null,
			}),
		});
		const agent = make({
			llm: m.llm,
			records: () => ({
				plans: [],
				goals: [goal],
				conflicts: [],
				questions: [],
			}),
		});
		agent.observe({
			id: "u1",
			who: "user",
			text: "学習のどこで止まったかが先生に伝わるのが印象的でした。",
			at: 0,
		});
		await agent.step(1, () => ({ busy: false, speechStopped: true }), sig());
		expect(
			agent.view().items.filter((item) => item.status === "open"),
		).toHaveLength(2);
		agent.observe({
			id: "u2",
			who: "user",
			text: "雨の石畳が歩く向きによって青にも黒にも見える短編がありました。",
			at: 5_000,
		});
		expect(agent.askForReply(5_000)).toBeNull();
		agent.observe({
			id: "r2",
			who: "reply",
			text: "鮮やかな描写ですね。",
			at: 5_000,
		});
		agent.infoChanged(5_000);
		const out = await agent.step(35_000, idle, sig());
		expect(out.tickets).toMatchObject([
			{ kind: "speak", utterance: "振り向く動きが場面を切り替える" },
		]);
		expect(
			m.calls
				.filter((call) => call.kind === "compose")
				.map((call) => call.data["item"]),
		).toMatchObject([{ topic: "石畳" }]);
		for (const call of m.calls.filter((call) => call.kind === "plan")) {
			expect(call.data["inConversation"]).toBe(true);
			expect(call.data["user"]).not.toHaveProperty("goals");
		}
		const idleAt = agent.conversationUntil()!;
		agent.infoChanged(idleAt);
		await agent.step(
			idleAt,
			() => ({ busy: false, speechStopped: true }),
			sig(),
		);
		const idlePlan = m.calls
			.filter((call) => call.kind === "plan")
			.at(-1)!.data;
		expect(idlePlan).not.toHaveProperty("inConversation");
		expect(idlePlan["user"]).toMatchObject({
			goals: [{ id: "goal:g1", text: goal.text, state: "waiting" }],
		});
	});

	test("in a talk, what is said is on the topic of the user's latest words (review 2026-11-10 evening 3.5)", async () => {
		// The CLI, 2026-11-10 874 s: a question on the heater for the printer, tied to words of
		// three minutes before, came twenty seconds after the user turned to a cat that had died.
		const m = scripted({
			plan: (d, n) => {
				const conv = d["conversation"] as { id: string; text: string }[];
				return n === 1
					? {
							...plan({
								...add("ask", "印刷する部屋の暖房", [conv.at(-1)!.id]),
								topic: "3Dプリンター",
							}),
							focus: "3Dプリンター",
						}
					: { ...plan(), focus: "猫" };
			},
		});
		const agent = make({ llm: m.llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "これから冬だから温度管理が難しいかもね",
			at: 0,
		});
		agent.observe({ id: "r1", who: "reply", text: "そうですね。", at: 0 });
		agent.setQuiet({ scope: "speech", minutes: 1, at: 0 });
		await agent.step(0, idle, sig());
		agent.observe({
			id: "u2",
			who: "user",
			text: "前にもう一匹三毛猫がいたのですが、一昨年あたりに死んじゃいました",
			at: 90_000,
		});
		agent.observe({
			id: "r2",
			who: "reply",
			text: "そうでしたか。",
			at: 90_000,
		});
		agent.infoChanged(90_000);
		await agent.step(90_000, idle, sig());
		agent.observe({
			id: "u3",
			who: "user",
			text: "エリと、あみちゃんは同時に飼ってたときもあって",
			at: 140_000,
		});
		agent.observe({
			id: "r3",
			who: "reply",
			text: "仲良しだったんですね。",
			at: 140_000,
		});
		// Within five minutes of the heater words, but the user is on the cat now: it waits.
		const out = await agent.step(160_000, idle, sig());
		expect(out.compose).toBeNull();
		expect(agent.askForReply(160_000)).toBeNull();
		const heater = agent
			.view()
			.items.find((i) => i.text === "印刷する部屋の暖房");
		expect(heater?.status).toBe("open");
		// When the talk is over, it may come (as a topic from elsewhere does).
		// (The talk is over one ms past the five minutes: no step at the very moment.)
		expect(agent.nextAt(160_000)).toBe(140_000 + 300_000 + 1);
	});

	test("what asks the user something: a question anywhere in the text, not only at its end", () => {
		for (const t of [
			"好きな食べ物は？",
			"次に出かける予定はありますか。",
			// The CLI, 2026-11-10 689 s: a sentence after the question (review 2026-11-10 evening 3.1).
			"印刷する部屋の暖房は大丈夫ですか？ 風が直接当たると、温度が安定しにくいこともあるそうです。",
			"どんな子だったのか、よければ聞かせてください。",
			"よかったら、どこで買ったか教えてもらえますか",
			"ご出身はどちらですか？",
		])
			expect([t, asksQuestion(t)]).toEqual([t, true]);
		for (const t of [
			"いいですね。",
			"そうですか。それは大変でしたね。",
			"「有毒ガスが出るの？」という点は、換気をすれば心配は小さいそうです。",
			"教えてくれてありがとうございます。",
		])
			expect([t, asksQuestion(t)]).toEqual([t, false]);
	});

	test("the plan's refs are checked: unknown refs, research without a reason, talk without a note", async () => {
		const m = scripted({
			plan: () =>
				plan(
					add("research", "理由なし"),
					add("ask", "知らない参照", ["memory:zz"]),
					add("talk", "メモなし"),
					add("ask", "ok"),
				),
		});
		const agent = make({ llm: m.llm });
		const out = await agent.step(0, idle, sig());
		expect(out.plan?.rejected).toEqual([
			"research:needs_user_reason",
			"ask:unknown_ref",
			"talk:needs_one_note",
		]);
		expect(out.plan?.added.map((a) => a.text)).toEqual(["ok"]);
	});

	test("forgetting the user's words drops what rests on them, and what was said from it", async () => {
		const m = scripted({
			plan: (d) =>
				plan(
					add("ask", "深掘り", [
						(d["conversation"] as { id: string }[])[0]!.id,
					]),
				),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "秘密の話", at: 0 });
		// Its own question comes once the talk pauses.
		const out = await agent.step(180_000, idle, sig());
		agent.recordDelivery({
			ticketId: out.tickets[0]!.id,
			at: 180_000,
			status: "succeeded",
		});
		expect(agent.view().said.map((s) => s.who)).toEqual(["user", "own"]);
		agent.forget(["u1"]);
		expect(agent.view().said).toEqual([]);
		expect(agent.view().items).toEqual([]);
	});

	test("busy: no plan and no speech; research may still start", async () => {
		const m = scripted({});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "x", at: 0 });
		agent.requestResearch({ text: "A", at: 0 });
		const out = await agent.step(0, () => ({ busy: true }), sig());
		expect(out.plan).toBeNull();
		expect(out.tickets.map((t) => t.kind)).toEqual(["research"]);
		expect(m.calls.length).toBe(0);
	});

	test("review 2026-11-10: covered with no note (an earlier request) or a note not there is dropped, not thrown", async () => {
		for (const coveredBy of [null, "note:missing"]) {
			const m = scripted({
				plan: (_d, n) =>
					n === 1
						? plan(add("research", "辛いラーメンの新作", ["u1"]))
						: plan(),
				check: () => ({
					verdict: "covered",
					coveredBy,
					request: null,
					reason: "前に頼んだものと同じ",
				}),
			});
			const agent = make({
				llm: m.llm,
				notes: () => [{ id: "n1", title: "t", summary: "s", at: 0, refs: [] }],
			});
			agent.observe({ id: "u1", who: "user", text: "辛いのが好き", at: 0 });
			const out = await agent.step(0, idle, sig());
			expect(out.check).toMatchObject({ verdict: "covered", coveredBy: null });
			expect(out.tickets.filter((t) => t.kind === "research")).toEqual([]);
			expect(agent.view().items.map((i) => [i.kind, i.status])).toEqual([
				["research", "dropped"],
			]);
		}
	});

	test("review 2026-11-10: research asked for that fails is told, not left in silence", async () => {
		const m = scripted({});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "京都の朝を調べて", at: 0 });
		agent.requestResearch({ text: "京都の朝", at: 0 });
		const out = await agent.step(0, () => ({ busy: true }), sig());
		const t = out.tickets.find((x) => x.kind === "research")!;
		agent.researchReturned({
			ticketId: t.id,
			at: 60_000,
			status: "failed",
			note: null,
		});
		const items = agent.view().items;
		expect(items.find((i) => i.kind === "research")).toMatchObject({
			status: "failed",
			endedAt: 60_000,
		});
		const told = items.find((i) => i.kind === "talk")!;
		expect(told).toMatchObject({
			requested: true,
			promised: true,
			noteId: null,
			status: "open",
			refs: ["u1"],
		});
		expect(told.text).toContain("「京都の朝」は、うまく調べられなかった");
		const next = await agent.step(60_000, idle, sig());
		expect(next.tickets).toMatchObject([
			{ kind: "speak", itemKind: "talk", itemId: told.id },
		]);
		// Asked again, it is not refused as a repeat of what failed.
		expect(
			agent.requestResearch({ text: "京都の朝", at: 70_000 }),
		).toHaveProperty("item");
	});

	test("review 2026-11-10: a promised research never returned fails after its time and is told; the agent's own is not", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("research", "辛い店の探し方", ["u1"])) : plan(),
		});
		const agent = make({ llm: m.llm });
		agent.observe({ id: "u1", who: "user", text: "辛いのが好き", at: 0 });
		// Its own research (from the plan) first; it fails: nothing to tell.
		const own = await agent.step(0, idle, sig());
		const t1 = own.tickets.find((x) => x.kind === "research")!;
		agent.researchReturned({
			ticketId: t1.id,
			at: 1,
			status: "failed",
			note: null,
		});
		expect(agent.view().items.filter((i) => i.kind === "talk")).toEqual([]);
		// What the reply said it would look into, never returned.
		agent.requestResearch({ text: "京都の朝", at: 2, requested: false });
		const out = await agent.step(2, () => ({ busy: true }), sig());
		expect(out.tickets.map((x) => x.kind)).toEqual(["research"]);
		await agent.step(2 + RESEARCH_TTL_MS, () => ({ busy: true }), sig());
		const items = agent.view().items;
		expect(
			items.find((i) => i.kind === "research" && i.text === "京都の朝"),
		).toMatchObject({ status: "failed" });
		expect(items.find((i) => i.kind === "talk")).toMatchObject({
			requested: false,
			promised: true,
			text: "調べておくと言った「京都の朝」は、うまく調べられなかった",
		});
	});

	test("2026-11-28: a research the user asked for counts as running for 20 minutes, not 10", async () => {
		const agent = make({ llm: scripted({ plan: () => plan() }).llm });
		agent.observe({
			id: "u1",
			who: "user",
			text: "京都の朝を詳しく調べて",
			at: 0,
		});
		agent.requestResearch({ text: "京都の朝", at: 0 });
		const out = await agent.step(0, () => ({ busy: true }), sig());
		expect(out.tickets.map((x) => x.kind)).toEqual(["research"]);
		await agent.step(RESEARCH_TTL_MS + 1, () => ({ busy: true }), sig());
		expect(agent.view().items.find((i) => i.text === "京都の朝")).toMatchObject(
			{ status: "doing" },
		);
		await agent.step(REQUESTED_RESEARCH_TTL_MS, () => ({ busy: true }), sig());
		expect(agent.view().items.find((i) => i.text === "京都の朝")).toMatchObject(
			{ status: "failed" },
		);
	});

	test("review 2026-11-10: the promises still open and the quiet outlive a restart; working memory does not", async () => {
		const m = scripted({
			plan: (_d, n) =>
				n === 1 ? plan(add("ask", "最近ハマっていること")) : plan(),
		});
		const a = make({ llm: m.llm });
		a.observe({ id: "u1", who: "user", text: "京都の朝と夜を調べて", at: 0 });
		a.requestResearch({ text: "京都の朝", at: 0 });
		a.requestResearch({ text: "京都の夜", at: 0 });
		const out = await a.step(0, idle, sig());
		const first = out.tickets.find((x) => x.kind === "research")!;
		// The agent's own question is working memory: it is not kept.
		expect(a.view().items.map((i) => [i.kind, i.status])).toEqual([
			["research", "doing"],
			["research", "open"],
			["ask", "open"],
		]);
		a.setQuiet({ scope: "speech", minutes: 60, at: 0 });
		// The host stores it as JSON and passes it back after the restart.
		const saved = JSON.parse(JSON.stringify(a.snapshot(1))) as AgendaSnapshot;
		expect(saved.items.map((i) => [i.kind, i.text])).toEqual([
			["research", "京都の朝"],
			["research", "京都の夜"],
		]);
		const b = make({ llm: m.llm, startedAt: 2, restore: saved });
		expect(b.view().items.map((i) => [i.text, i.status])).toEqual([
			["京都の朝", "open"],
			["京都の夜", "open"],
		]);
		expect(b.view().said).toEqual([]);
		expect(b.view().quiet.speechUntil).toBe(3_600_000);
		// The running one comes back queued and starts again first; new ids go on after the old.
		const again = await b.step(2, () => ({ busy: true }), sig());
		expect(again.tickets).toMatchObject([
			{ kind: "research", text: "京都の朝", requested: true },
		]);
		expect(again.tickets[0]!.id).not.toBe(first.id);
		b.observe({ id: "u2", who: "user", text: "昼も", at: 3 });
		const r = b.requestResearch({ text: "京都の昼", at: 3 });
		expect("item" in r && saved.items.some((i) => i.id === r.item.id)).toBe(
			false,
		);
		// What was promised and told is gone from the next snapshot.
		b.researchReturned({
			ticketId: again.tickets[0]!.id,
			at: 4,
			status: "failed",
			note: null,
		});
		expect(b.snapshot(5).items.map((i) => [i.kind, i.text])).toEqual([
			["research", "京都の夜"],
			["research", "京都の昼"],
			[
				"talk",
				"頼まれた調べもの「京都の朝」は、うまく調べられなかった（もう一度頼まれればやり直せる）",
			],
		]);
		// A snapshot is checked before it is trusted.
		expect(() =>
			make({
				llm: m.llm,
				restore: { ...saved, version: 2 } as unknown as AgendaSnapshot,
			}),
		).toThrow();
	});
});

describe("initiative from the material already available", () => {
	test.each([
		"empty",
		"note",
		"memoryOnly",
		"fromUser",
		"fromMemory",
		"useResult",
		"waiting",
		"busy",
	] as const)(
		"first usable speech and planning boundary (%s)",
		async (mode) => {
			const notes: NoteRef[] =
				mode === "note"
					? [
							{
								id: "n",
								at: 100,
								title: "道",
								summary: "朝は混む",
								refs: ["u"],
							},
						]
					: [];
			const m = scripted({
				plan: (data, n) => {
					if (mode === "useResult" && n === 2) {
						expect(data.notes).toMatchObject([
							{ id: "note:n", talkedAbout: false },
						]);
						return plan(add("talk", "昼に歩く案", ["note:n", "u"], 4));
					}
					if (n !== 1 || mode === "empty") return plan();
					const research =
						mode === "fromUser" ||
						mode === "fromMemory" ||
						mode === "useResult";
					const ref =
						mode === "note"
							? "note:n"
							: mode === "fromMemory" ||
								  mode === "useResult" ||
								  mode === "memoryOnly"
								? "memory:m"
								: "u";
					return {
						...plan({
							...add(research ? "research" : "talk", "歩道の混雑", [ref], 4),
							topic: "散歩",
						}),
						focus: "散歩",
					};
				},
				compose: (data) => {
					if (mode === "note" || mode === "fromUser" || mode === "useResult")
						expect(data.note).toMatchObject({ summary: "朝は混む" });
					return {
						utterance: "昼に歩くと混雑を避けやすそうです。",
						questions: 0,
						decline: null,
						reportRefs: [],
					};
				},
			});
			const agent = make({
				llm: m.llm,
				notes: () => notes,
				known: () => [{ id: "m", text: "散歩" }],
			});
			agent.observe({
				id: "u",
				at: 10,
				who: "user",
				text: "散歩の時間を決めたい。",
			});
			agent.observe({
				id: "r",
				at: 100,
				who: "reply",
				text: mode === "waiting" ? "何時にしますか？" : "これからですね。",
			});
			const host = () => ({ busy: mode === "busy" });
			const speech: number[] = [],
				researches: number[] = [],
				rejected: string[] = [],
				triggers: string[] = [];
			for (const at of [20_000, 20_001, 25_000, 65_000, 325_000]) {
				const step = await agent.step(at, host, sig());
				if (step.plan) {
					rejected.push(...step.plan.rejected);
					triggers.push(step.plan.trigger);
				}
				for (const ticket of step.tickets) {
					if (ticket.kind === "research") {
						researches.push(at);
						agent.researchStarted(ticket.id, true, at);
						const note = {
							id: "n",
							at: at + 1,
							title: "道",
							summary: "朝は混む",
							refs: ticket.refs,
						};
						notes.push(note);
						agent.researchReturned({
							ticketId: ticket.id,
							at: at + 1,
							status: "succeeded",
							note,
						});
					} else {
						expect(ticket.utterance).toBe("昼に歩くと混雑を避けやすそうです。");
						speech.push(at);
						agent.recordDelivery({
							ticketId: ticket.id,
							status: "succeeded",
							at,
						});
					}
				}
			}
			expect(rejected).toEqual(
				mode === "memoryOnly" ? ["talk:needs_one_note"] : [],
			);
			expect(researches).toEqual(
				["fromUser", "fromMemory", "useResult"].includes(mode) ? [20_000] : [],
			);
			expect(speech).toEqual(
				mode === "note"
					? [20_000]
					: mode === "fromUser" || mode === "useResult"
						? [20_001]
						: mode === "waiting"
							? [65_000]
							: [],
			);
			expect(m.count("compose")).toBe(speech.length);
			expect(agent.view().awaitingUserAnswer).toBe(mode === "waiting");
			if (mode === "busy" || mode === "empty") {
				expect(triggers).toEqual(mode === "busy" ? [] : ["scheduled", "dig"]);
				expect(agent.nextPlanAt(325_000, host())).toBe(
					mode === "busy" ? null : 3_620_001,
				);
			}
		},
	);
});
