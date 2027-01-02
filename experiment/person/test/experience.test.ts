import { afterEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zodTextFormat } from "openai/helpers/zod";
import { createPersonStore, type PersonStore } from "../store.ts";
import { createPersonRuntime, scheduleThink } from "../runtime.ts";
import { createSandbox } from "../sandbox.ts";
import {
	defaultPersonConfig,
	memoryConsolidationSchema,
	type DriveEvent,
} from "../types.ts";
import type { LunaClient } from "../luna.ts";
import type { Experience } from "../experience.ts";
import { deliver } from "../delivery.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fresh() {
	const dir = mkdtempSync(join(tmpdir(), "person-experience-"));
	dirs.push(dir);
	return createPersonStore(dir);
}
function record(
	store: PersonStore,
	id: string,
	overrides: Partial<Omit<Experience, "id">> = {},
) {
	const note = store.writeWiki({
		id,
		title: "地図 " + id,
		body: "河川の比較 " + id,
	});
	const wiki = { id, revision: note.revision! };
	store.experience.record({
		at: Date.now(),
		goal: "古地図の流路 " + id,
		action: "knowledge",
		initiative: "self",
		outcome: "advanced",
		result: "旧河道 " + id,
		remaining: "橋はいつできたか",
		sources: ["https://example.org/" + id],
		wiki,
		refs: [`wiki:${id}@${wiki.revision}`],
		...overrides,
	});
	return wiki;
}
const waitUntil = async (f: () => boolean) => {
	for (let i = 0; i < 250 && !f(); i++) await Bun.sleep(4);
	expect(f()).toBe(true);
};
function harness(store: PersonStore) {
	const events: DriveEvent[] = [];
	const calls: string[] = [];
	const prompts: string[] = [];
	const state = { seconds: 3600, speak: false };
	const luna: LunaClient = {
		async completeTools(r) {
			calls.push(r.layer);
			prompts.push(JSON.stringify(r.input));
			return { text: "了解", usd: 0, opaqueOutput: [], toolCalls: [] };
		},
		async completeStructured(r) {
			calls.push(r.layer);
			prompts.push(r.prompt);
			const ctx = JSON.parse(r.prompt);
			if (r.layer === "think") {
				const schema = zodTextFormat(r.schema, r.schemaName).schema;
				expect(schema.required).toContain("nextThinkInSec");
				return {
					usd: 0,
					value: r.schema.parse({
						...(ctx.research ? { targetResearchId: null } : {}),
						nextThinkInSec: state.seconds,
						initiative: null,
						thought: "小休止",
						userFocus: "",
						goal: "",
						nextAction: state.speak ? "ask" : "rest",
						targetInterestId: null,
						targetKnowledgeUnknownId: null,
						speech: state.speak
							? {
									kind: "share",
									topic: "舟",
									text: "舟は橋をくぐったよ。",
									refs: [],
								}
							: null,
					}),
				};
			}
			if (r.layer === "memory") {
				const schema = zodTextFormat(r.schema, r.schemaName).schema;
				expect((schema.required as string[]).includes("reflection")).toBe(
					!!ctx.observations,
				);
				return {
					usd: 0,
					value: r.schema.parse({
						summary: "整理",
						upserts: [],
						resolvedUnknownIds: [],
						newUnknowns: [],
						...(ctx.observations
							? {
									reflection: {
										hypothesis:
											"古地図と現在の街を見比べることに惹かれるようだ",
										experienceIds: ctx.observations.map(
											(o: { id: string }) => o.id,
										),
										replaceId: null,
									},
								}
							: {}),
					}),
				};
			}
			throw new Error("unexpected " + r.layer);
		},
		async webSearch() {
			throw new Error("unexpected search");
		},
	};
	const runtime = createPersonRuntime({
		store,
		luna,
		sandbox: createSandbox(store.sandboxDir),
		config: defaultPersonConfig(store.dataDir),
		emit: (e) => events.push(e),
	});
	return { runtime, calls, prompts, state, events };
}

test("the model chooses a delay from completion for every action, bounded by future commitments", () => {
	const task = { id: "work", goal: "天気", userTurnId: "u", waitUntil: 45000 };
	const plan = (seconds: number) =>
		scheduleThink(10000, 9000, seconds, null, [task]);
	expect(plan(2)).toEqual({ source: "think", nextThinkAt: 12000 });
	expect(plan(7200)).toEqual({ source: "research", nextThinkAt: 45000 });
	expect(scheduleThink(50000, 40000, 100, null, [task]).nextThinkAt).toBe(
		50000,
	);
	expect(scheduleThink(50000, 46000, 100, null, [task]).nextThinkAt).toBe(
		150000,
	);
	expect(scheduleThink(10000, 9000, 1, 500, [])).toEqual({
		source: "fixed",
		nextThinkAt: 10500,
	});
	expect(scheduleThink(10000, 9000, 0, null, []).nextThinkAt).toBe(18000);
	expect(scheduleThink(10000, 9000, 1, null, [], true)).toEqual({
		source: "input",
		nextThinkAt: null,
	});
	expect(scheduleThink(10000, 9000, 1, null, [task], true)).toEqual({
		source: "research",
		nextThinkAt: 45000,
	});
	expect(
		scheduleThink(10000, 9000, 1, null, [{ ...task, waitUntil: 0 }], true),
	).toEqual({ source: "think", nextThinkAt: 11000 });
});

test("a long rest uses one Think, allows independent speech, and wakes on input", async () => {
	const { runtime, calls, events, state } = harness(fresh());
	state.speak = true;
	runtime.start();
	try {
		await waitUntil(() => !!runtime.status().drive.nextThinkAt);
		const first = runtime.status().drive;
		expect(first.nextThinkAt! - first.lastStepAt!).toBe(3600000);
		expect(calls).toEqual(["think"]);
		await waitUntil(() => events.some((e) => e.type === "ask_spoken"));
		state.speak = false;
		state.seconds = 7;
		expect(await runtime.submitUserMessage("やあ")).toBe("了解");
		await waitUntil(
			() => events.filter((e) => e.type === "drive_scheduled").length === 2,
		);
		const second = runtime.status().drive;
		expect(second.nextThinkAt! - second.lastStepAt!).toBe(7000);
		expect(calls.filter((c) => c === "think")).toHaveLength(2);
		expect(calls.filter((c) => c === "gate" || c === "ask")).toHaveLength(0);
		runtime.pause();
		expect(runtime.status().drive.nextThinkAt).toBeNull();
	} finally {
		await runtime.stop();
	}
});

test("suggestions, requests, duplicate sources and non-progress do not become self evidence", () => {
	const store = fresh();
	record(store, "a");
	record(store, "b", { initiative: "suggestion" });
	record(store, "c", { initiative: "request" });
	record(store, "d", { outcome: "unchanged" });
	record(store, "e", { sources: ["https://example.org/a"] });
	record(store, "f", { sources: [] });
	record(store, "samepage", { sources: ["https://example.org/a#p2"] });
	expect(store.experience.reviewBatch()).toBeUndefined();
	expect(store.experience.context("パンの焼き方")).toBeUndefined();
	record(store, "g");
	const batch = store.experience.reviewBatch()!;
	expect(batch.observations).toHaveLength(2);
});

for (const invalid of ["duplicate", "unknown"] as const) {
	test(`a fresh review rejects ${invalid} experience IDs`, () => {
		const store = fresh();
		record(store, "a");
		record(store, "b");
		const batch = store.experience.reviewBatch()!;
		const id = batch.observations[0]!.id;
		store.experience.finishReview(batch, {
			hypothesis: "誤帰属",
			experienceIds: [id, invalid === "duplicate" ? id : "not-in-batch"],
			replaceId: null,
		});
		expect(store.experience.context("古地図")?.selfHypothesis).toBeUndefined();
		expect(store.experience.reviewBatch()).toBeUndefined();
	});
}

test("two independent investigations share a single background memory call, survive restart, and stay out of unrelated prompts", async () => {
	const store = fresh();
	const user = store.appendChat({
		role: "user",
		text: "古地図の流路",
		refs: [],
		at: Date.now(),
	});
	store.markConsolidated(user.id);
	record(store, "kawa");
	record(store, "mizu");
	const { runtime, prompts, calls } = harness(store);
	await runtime.drive.step(new AbortController().signal);
	await waitUntil(() => !!store.experience.context("古地図")?.selfHypothesis);
	expect(calls).toEqual(["memory", "think"]);
	expect(prompts.filter((p) => p.includes('"observations"'))).toHaveLength(1);
	expect(store.selfMemories()).toEqual([]);
	const next = createPersonStore(store.dataDir);
	expect(next.experience.reviewBatch()).toBeUndefined();
	const again = harness(next);
	await again.runtime.drive.step(new AbortController().signal);
	expect(again.calls).toEqual(["think"]);
	expect(
		JSON.parse(again.prompts[0]!).selfHypothesis.experienceIds,
	).toHaveLength(2);
	await again.runtime.submitUserMessage("猫");
	expect(again.prompts.at(-1)).not.toContain('"experiences"');
	expect(again.prompts.at(-1)).not.toContain("見比べることに惹かれる");
	next.writeWiki({ id: "kawa", title: "更新", body: "訂正" });
	expect(next.experience.context("古地図")?.selfHypothesis).toBeUndefined();
	expect(
		createPersonStore(store.dataDir).experience.context("古地図")?.experiences,
	).toHaveLength(1);
});

test("a later batch can revise or withdraw a hypothesis and forgetting an observation removes its dependent hypothesis", () => {
	const store = fresh();
	const review = (
		prefix: string,
		value: string | null,
		replaceId: string | null,
	) => {
		record(store, prefix + "1");
		record(store, prefix + "2");
		const batch = store.experience.reviewBatch()!;
		store.experience.finishReview(batch, {
			hypothesis: value,
			experienceIds: batch.observations.map((o) => o.id),
			replaceId,
		});
		return store.experience.context("古地図")?.selfHypothesis;
	};
	const a = review("a", "地図に惹かれる", null)!;
	const b = review("b", "川跡の変化に惹かれる", a.id)!;
	expect(b.hypothesis).toBe("川跡の変化に惹かれる");
	expect(review("c", null, b.id)).toBeUndefined();
	const d = review("d", "運河が気になる", null)!;
	expect(store.forgetMemories(d.experienceIds[0]!)).toBe(1);
	const again = createPersonStore(store.dataDir);
	expect(again.experience.context("古地図")?.selfHypothesis).toBeUndefined();
	expect(again.experience.reviewBatch()).toBeUndefined();
});

test("the same experience follows a draft through delivery and restart", () => {
	const store = fresh();
	const wiki = record(store, "kawa");
	const ctx = () => store.experience.context("古地図")?.experiences[0];
	expect(ctx()?.delivery).toBe("unconfirmed");
	const ask = store.enqueueAsk({
		kind: "share",
		topic: "川",
		text: "地図に川があった",
		whyForUser: "発見",
		origin: "web",
		finding: {
			...wiki,
			title: "地図",
			summary: "流路",
			change: "変化",
			refs: [],
		},
	}).ask!;
	expect(ctx()?.delivery).toBe("draft");
	deliver(
		store,
		ask,
		{
			at: Date.now(),
			role: "proactive",
			text: ask.text,
			refs: [],
			purpose: "share",
		},
		() => {},
	);
	expect(ctx()?.delivery).toBe("spoken");
	expect(
		createPersonStore(store.dataDir).experience.context("古地図")
			?.experiences[0]?.delivery,
	).toBe("spoken");
});

test("a postponed commitment wakes the next Think without prompting the speech loop", async () => {
	const store = fresh();
	// The deadline is shorter than the model's hour-long choice.
	store.saveResearch([
		{ id: "r1", goal: "測定", waitUntil: Date.now() + 250, userTurnId: "u" },
	]);
	const { runtime, events, calls } = harness(store);
	runtime.start();
	try {
		await waitUntil(
			() => events.filter((e) => e.type === "drive_scheduled").length >= 2,
		);
		expect(
			events.flatMap((e) => (e.type === "drive_scheduled" ? [e.source] : [])),
		).toEqual(["research", "think"]);
		expect(calls).toEqual(["think", "think"]);
	} finally {
		await runtime.stop();
	}
});

test("a user preference and a suggestion keep their labels and are never self observations", async () => {
	const store = fresh();
	for (const kind of ["suggestion", "preference"] as const) {
		const text = kind === "suggestion" ? "陶芸を勧めたい" : "珈琲が好き";
		const m = store.appendChat({
			role: "user",
			text,
			at: Date.now(),
			refs: [],
		});
		store.upsertMemory({
			subject: "user",
			origin: "user",
			kind,
			text,
			refs: [m.id],
		});
		store.markConsolidated(m.id);
	}
	const { runtime, prompts, calls } = harness(createPersonStore(store.dataDir));
	await runtime.drive.step(new AbortController().signal);
	const ctx = JSON.parse(prompts[0]!);
	expect(ctx.userMemories.map((m: { kind: string }) => m.kind)).toEqual([
		"preference",
		"suggestion",
	]);
	expect(ctx.selfMemories).toEqual([]);
	expect(ctx.experiences).toBeUndefined();
	expect(ctx.selfHypothesis).toBeUndefined();
	expect(calls).toEqual(["think"]);
});

test("a newer combined source does not hide two independent advances without notes", () => {
	const store = fresh();
	const observe = (goal: string, sources: string[]) =>
		store.experience.record({
			action: "knowledge",
			initiative: "self",
			at: 100,
			goal,
			outcome: "advanced",
			result: "比較",
			remaining: "",
			sources,
			refs: [],
		});
	const a = "https://example.org/a",
		b = "https://example.org/b";
	observe("図面", [a]);
	observe("標高", [b]);
	observe("比較表", [a, b]);
	const batch = store.experience.reviewBatch()!;
	expect(batch.observations.map((o) => o.goal).sort()).toEqual([
		"図面",
		"標高",
	]);
	store.experience.finishReview(batch, null);
	expect(store.experience.reviewBatch()).toBeUndefined();
});

test("Think recalls an active project after unrelated chat, but keeps it out of the user reply and due research", async () => {
	const store = fresh();
	record(store, "kawa");
	const { node } = store.spawnInterest({
		topic: "古地図",
		why: "川跡を探す",
		axis: "self",
		derivedFrom: null,
	});
	store.updateInterest(node.id, { status: "active" });
	const { runtime, calls, prompts } = harness(store);
	try {
		await runtime.submitUserMessage("猫");
		expect(prompts[0]).not.toContain('"experiences"');
		await runtime.drive.step(new AbortController().signal);
		expect(
			JSON.parse(prompts[calls.indexOf("think")]!).experiences[0].goal,
		).toContain("古地図");
		store.saveResearch([
			{ id: "work", goal: "焙煎の温度", userTurnId: store.latestUserId()! },
		]);
		await runtime.drive.step(new AbortController().signal);
		expect(
			JSON.parse(prompts[calls.lastIndexOf("think")]!).experiences,
		).toBeUndefined();
		expect(calls.filter((layer) => layer === "think")).toHaveLength(2);
	} finally {
		await runtime.stop();
	}
});

test("a question is not a delivery, and a successful retry survives draft retention", () => {
	const store = fresh();
	const wiki = record(store, "river");
	const finding = {
		...wiki,
		title: "地図",
		summary: "川",
		change: "流路",
		refs: [],
	};
	const common = {
		origin: "web" as const,
		topic: "地図",
		whyForUser: "川",
		finding,
	};
	const status = () =>
		store.experience.context("古地図")?.experiences[0]?.delivery;
	const q = store.enqueueAsk({
		...common,
		kind: "question",
		text: "何年の地図がいい？",
	}).ask!;
	store.setAskStatus(q.id, "spoken");
	expect(status()).toBe("unconfirmed");
	const draft = store.enqueueAsk({
		...common,
		kind: "share",
		text: "河川を確認した",
	}).ask!;
	store.setAskStatus(draft.id, "dropped");
	expect(status()).toBe("dropped");
	const retry = store.enqueueAsk({
		...common,
		kind: "share",
		text: "東側は埋め立てられていた",
	}).ask!;
	store.setAskStatus(retry.id, "spoken");
	expect(status()).toBe("spoken");
	const history = store.listAsks();
	// Advance the bounded history by filling the rest with unrelated closed drafts.
	writeFileSync(
		join(store.dataDir, "asks.json"),
		JSON.stringify([
			...history,
			...Array.from({ length: 100 }, (_, i) => ({
				...q,
				id: "older-" + i,
				status: "dropped",
			})),
		]),
	);
	store.enqueueAsk({
		kind: "share",
		topic: "写真",
		text: "街の写真を比較しました",
		whyForUser: "街",
		origin: "web",
	});
	expect(store.listAsks().some((a) => a.id === retry.id)).toBe(false);
	expect(
		createPersonStore(store.dataDir).experience.context("古地図")
			?.experiences[0]?.delivery,
	).toBe("spoken");
});

test("a missing source after restart invalidates its observation and hypothesis", () => {
	const store = fresh();
	record(store, "a");
	record(store, "b");
	const batch = store.experience.reviewBatch()!;
	store.experience.finishReview(batch, {
		hypothesis: "川に惹かれる",
		experienceIds: batch.observations.map((o) => o.id),
		replaceId: null,
	});
	expect(store.experience.context("古地図")?.selfHypothesis).toBeDefined();
	rmSync(join(store.wikiDir, "a.md"));
	const restored = createPersonStore(store.dataDir);
	const ctx = restored.experience.context("古地図");
	expect(ctx?.experiences).toHaveLength(1);
	expect(ctx?.experiences[0]?.goal).toContain("流路 b");
	expect(ctx?.selfHypothesis).toBeUndefined();
});

test("invalid experience storage is preserved and write failure leaves the live session usable", async () => {
	const store = fresh();
	const file = join(store.dataDir, "experiences.json");
	writeFileSync(file, "{}");
	const { runtime, calls } = harness(store);
	try {
		const step = await runtime.drive.step(new AbortController().signal);
		expect(step.rested).toBe(true);
		expect(calls).toEqual(["think"]);
		record(store, "a");
		expect(store.experience.context("古地図")?.experiences).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe("{}");
	} finally {
		await runtime.stop();
	}
	const other = fresh();
	expect(other.experience.context("古地図")).toBeUndefined();
	mkdirSync(join(other.dataDir, "experiences.json"));
	record(other, "b");
	expect(other.experience.context("古地図")?.experiences).toHaveLength(1);
});

test("the model schema keeps suggestions and stated preferences on the user's side", () => {
	const parse = (subject: string, kind: string | null) =>
		memoryConsolidationSchema.safeParse({
			summary: "整理",
			resolvedUnknownIds: [],
			newUnknowns: [],
			upserts: [
				{
					subject,
					kind,
					origin: "user",
					text: "陶芸の話",
					tags: [],
					refs: ["msg-1"],
					replaceId: null,
				},
			],
		}).success;
	for (const kind of ["preference", "suggestion"]) {
		expect(parse("user", kind)).toBe(true);
		expect(parse("self", kind)).toBe(false);
	}
	expect(parse("self", null)).toBe(true);
});
