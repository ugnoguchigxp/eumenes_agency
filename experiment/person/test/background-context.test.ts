import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LunaClient } from "../luna.ts";
import { runCuriosityPhase } from "../phases/curiosity.ts";
import { createMemoryAgent } from "../phases/memory.ts";
import { createPersonStore } from "../store.ts";
import {
	curiosityOutputSchema,
	defaultPersonConfig,
	independentCuriosityOutputSchema,
} from "../types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "person-background-context-"));
	dirs.push(dir);
	const store = createPersonStore(dir);
	const prompts: string[] = [];
	const schemas: unknown[] = [];
	const luna: LunaClient = {
		async completeStructured(req) {
			prompts.push(req.prompt);
			schemas.push(req.schema);
			const value = req.schema.parse(
				req.layer === "memory"
					? {
							summary: "整理",
							upserts: [],
							newUnknowns: [],
							resolvedUnknownIds: [],
						}
					: {
							interpretation: "検討",
							spawns: [],
							updates: [],
							knowledgeUnknownTriages: [],
						},
			);
			return { value, usd: 0 };
		},
		async completeTools() {
			throw Error("unexpected tool");
		},
		async webSearch() {
			throw Error("unexpected search");
		},
	};
	return {
		store,
		prompts,
		schemas,
		luna,
		config: defaultPersonConfig(dir),
		emit: () => {},
		now: () => 10,
	};
}

test("memory retains an older correction target, a delayed question and every pending turn without replaying old notes", async () => {
	const input = fixture();
	const { store, prompts } = input;
	const user = (text: string) =>
		store.appendChat({ role: "user", text, at: 1, refs: [] });
	const target = store.addMemory({ origin: "user", text: "朝食は玄米" });
	for (let i = 0; i < 12; i++)
		store.addMemory({ origin: "user", text: "item" + i });
	user("整理済みの古い会話");
	const q = store.appendChat({
		role: "proactive",
		text: "朝食は？",
		at: 1,
		refs: [],
	});
	store.markConsolidated(user("別件").id);
	const answer = user("朝食を玄米からパンに変更");
	store.appendChat({
		role: "assistant",
		text: "わかった",
		at: 1,
		refs: [],
		resolution: {
			questionTurnId: q.id,
			replyTurnId: answer.id,
			status: "answered",
		},
	});
	const last = user("あ".repeat(301) + "末尾");
	store.appendChat({
		role: "proactive",
		text: "未返答の質問",
		at: 1,
		refs: [],
	});
	store.writeWiki({ id: "note", title: "直近のノート", body: "記録" });
	const agent = createMemoryAgent({
		...input,
		activity: () => 0,
		recentActions: [],
		onSummary: () => {},
	});
	const run = async () => {
		agent.request();
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	await run();
	expect(store.consolidatedUserId()).toBe(last.id);
	const first = prompts[0]!;
	expect(first).toContain(target.id);
	expect(first).not.toContain("item0");
	expect(first).not.toContain("整理済みの古い会話");
	expect(first).toContain(q.id);
	expect(first).toContain(answer.text);
	expect(first).toContain(last.text);
	expect(first.match(/未返答の質問/g)).toHaveLength(1);
	expect(first).toContain("直近のノート");
	user("続き");
	user("次の話題");
	await run();
	expect(prompts).toHaveLength(2);
	expect(prompts[1]!).not.toContain("直近のノート");
	expect(prompts[1]!).not.toContain(q.id);
});

test("curiosity keeps the chosen older branch in a bounded sample and separates personal exploration from the conversation", async () => {
	const input = fixture();
	const { store, prompts } = input;
	const targetInterest = store.seedInterest(
		"古い枝",
		"最初の観察",
		1,
		"self",
	).node;
	for (let i = 0; i < 20; i++)
		store.seedInterest("branch" + i, "新しい観察", i + 2, "self");
	store.appendChat({ role: "user", text: "会話の一節", at: 2, refs: [] });
	store.addMemory({ origin: "user", text: "本人の希望" });
	for (let i = 0; i < 8; i++)
		store.addKnowledgeUnknown({
			topic: "観察",
			question: "question" + i,
			why: "探索",
		});
	const request = {
		...input,
		targetInterest,
		goal: "別の問い",
		userFocus: "会話の焦点",
		signal: new AbortController().signal,
	};
	await runCuriosityPhase({ ...request, independent: true });
	const personal = JSON.parse(prompts[0]!);
	expect(personal.targetInterestId).toBe(targetInterest.id);
	expect(personal.interests).toHaveLength(10);
	expect(personal.interests.map((i: { id: string }) => i.id)).toContain(
		targetInterest.id,
	);
	expect(personal.untriagedKnowledgeUnknowns).toHaveLength(6);
	expect(store.listKnowledgeUnknowns(["open"])).toHaveLength(8);
	expect(personal.userFocus).toBeUndefined();
	expect(personal.recentChat).toBeUndefined();
	expect(personal.userMemories).toBeUndefined();
	await runCuriosityPhase(request);
	expect(input.schemas).toEqual([
		independentCuriosityOutputSchema,
		curiosityOutputSchema,
	]);
	expect(prompts[1]!).toContain("会話の焦点");
	expect(prompts[1]!).toContain("会話の一節");
	expect(prompts[1]!).toContain("本人の希望");
});

test("a private inquiry may originate with the user but cannot assign a new interest to them", () => {
	const proposal = <T extends "user" | "self" | "bridge">(axis: T) => ({
		interpretation: "確かめたい",
		spawns: [
			{
				topic: "鳥の声",
				why: "季節の変化",
				axis,
				origin: "user" as const,
				derivedFrom: null,
			},
		],
		updates: [],
		knowledgeUnknownTriages: [],
	});
	expect(curiosityOutputSchema.safeParse(proposal("user")).success).toBeTrue();
	expect(
		independentCuriosityOutputSchema.safeParse(proposal("user")).success,
	).toBeFalse();
	for (const axis of ["bridge", "self"] as const)
		expect(independentCuriosityOutputSchema.parse(proposal(axis))).toEqual(
			proposal(axis),
		);
	expect(
		independentCuriosityOutputSchema.safeParse({
			...proposal("user"),
			spawns: [],
		}).success,
	).toBeTrue();
});
