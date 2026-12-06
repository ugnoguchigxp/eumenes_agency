/**
 * Back after a while (spec Eumenes proactive-agent-attention-2026-12-04 §4): the host gives the
 * agent what it told the conversation meanwhile, and one promised line gathers it, said by the
 * usual rules; a reply after it does not tell the same notes again.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openSnapshotFile } from "../../runtime/agenda/state-file.ts";
import type { LlmPort, LlmRequest } from "../../src/index.ts";
import {
	agendaSnapshotSchema,
	createAgendaAgent,
	RETURN_LINES,
	returnSummarySchema,
	type AgendaTicket,
	type NoteRef,
} from "../../src/agenda/index.ts";
import { agendaReplyMessages } from "../../src/agenda/reply.ts";

const scripted = () => {
	const prompts: string[] = [];
	const llm: LlmPort = {
		complete<T>(req: LlmRequest<T>) {
			const plan = req.system.includes("この呼び出しは「計画」");
			if (!plan) prompts.push(req.prompt);
			const value = plan
				? { add: [], drop: [], focus: "" }
				: {
						utterance: "おかえりなさい。調べものはできています。",
						decline: null,
						emotion: "🙂",
						questions: 0,
						choice: false,
					};
			return Promise.resolve({
				value: req.schema.parse(value),
				model: "scripted",
				inputTokens: 1,
				outputTokens: 1,
				cacheReadTokens: 0,
				latencyMs: 1,
			});
		},
	};
	return { llm, prompts };
};
const notes: NoteRef[] = [
	{
		id: "n1",
		title: "起動スクリプト",
		summary: "原因は環境変数",
		at: 1_000,
		refs: ["u1"],
	},
];
const setup = () => {
	const m = scripted();
	const agent = createAgendaAgent({
		llm: m.llm,
		startedAt: 0,
		notes: () => notes,
	});
	agent.observe({ id: "u1", who: "user", text: "起動を調べて", at: 0 });
	return { agent, m };
};
const speaks = (tickets: readonly AgendaTicket[]) =>
	tickets.filter((t) => t.kind === "speak");
const HOUR = 3_600_000;

test("nothing told meanwhile: no line", () => {
	const { agent } = setup();
	expect(agent.returned({ at: HOUR, awayMs: HOUR, lines: [] })).toBeNull();
	expect(agent.view().items).toHaveLength(0);
});

test("one promised line gathers the newest lines, rests on all of them, and is said even off screen", async () => {
	const { agent, m } = setup();
	const lines = Array.from({ length: RETURN_LINES + 1 }, (_, i) => ({
		text: `伝えたこと${i}`,
		refs: [`m${i}`, ...(i === 0 ? ["note:n1"] : [])],
	}));
	const item = agent.returned({ at: HOUR, awayMs: 42 * 60_000, lines })!;
	expect(item).toMatchObject({ kind: "talk", promised: true });
	expect(item.away).toEqual({
		minutes: 42,
		lines: lines.slice(0, RETURN_LINES).map((l) => l.text),
	});
	expect(item.refs).toEqual(["m0", "note:n1", "m1", "m2"]);
	const out = await agent.step(
		HOUR,
		() => ({ busy: false, promisedOnly: true }),
		new AbortController().signal,
	);
	expect(speaks(out.tickets)).toHaveLength(1);
	expect(m.prompts.at(-1)).toContain('"away":{"minutes":42');
	// It outlives a restart.
	const kept = createAgendaAgent({
		llm: m.llm,
		startedAt: HOUR + 1,
		restore: agendaSnapshotSchema.parse(agent.snapshot(HOUR)),
	});
	expect(kept.view().items.find((i) => i.away)?.away).toEqual(item.away);
});

test("the 0.1.19 snapshot shape keeps the pending research and the welcome-back data through rollback", () => {
	const dir = mkdtempSync(join(tmpdir(), "agenda-rollback-"));
	try {
		const { agent, m } = setup();
		const request = agent.requestResearch({ text: "別件の調べもの", at: 0 });
		if (!("item" in request)) throw new Error("the research must be queued");
		const item = agent.returned({
			at: HOUR,
			awayMs: HOUR,
			lines: [
				{ text: "メモができました\n次の段階も確認済みです", refs: ["note:n1"] },
			],
		})!;
		const path = join(dir, "agenda-state.json");
		const earlySnapshot = agent.snapshot(HOUR);
		// Read the initial 0.1.20 representation, which still used an extra item property.
		const earlyItem = earlySnapshot.items.find((i) => i.id === item.id)!;
		earlySnapshot.items[earlySnapshot.items.indexOf(earlyItem)] = {
			...earlyItem,
			text: item.text,
			away: returnSummarySchema.parse(item.away),
		};
		writeFileSync(path, JSON.stringify(earlySnapshot));
		const file = openSnapshotFile(path);
		const newer = createAgendaAgent({
			llm: m.llm,
			startedAt: HOUR,
			restore: file.loaded!,
		});
		file.save(newer.snapshot(HOUR + 1));

		const legacy = agendaSnapshotSchema.extend({
			version: z.literal(1),
			items: z
				.array(agendaSnapshotSchema.shape.items.element.omit({ away: true }))
				.max(200),
		});
		const saved = legacy.parse(JSON.parse(readFileSync(path, "utf8")));
		expect(saved.items).toMatchObject([
			{ id: request.item.id, text: "別件の調べもの" },
			{ id: item.id, refs: ["note:n1"] },
		]);
		expect(saved.items[1]?.text).toContain("メモができました");
		// The previous reader's normal JSON write keeps the legacy fields it parsed.
		writeFileSync(path, JSON.stringify({ ...saved, at: HOUR + 2 }));
		const restored = createAgendaAgent({
			llm: m.llm,
			startedAt: HOUR + 3,
			restore: openSnapshotFile(path).loaded!,
		});
		expect(restored.view().items).toMatchObject([
			{ id: request.item.id, text: "別件の調べもの", status: "open" },
			{ id: item.id, text: item.text, away: item.away!, status: "open" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a forgotten line is not gathered, and a later return takes the place of one not said yet", () => {
	const { agent } = setup();
	agent.forget(["m1"]);
	const first = agent.returned({
		at: HOUR,
		awayMs: HOUR,
		lines: [{ text: "消えた", refs: ["m1"] }],
	});
	expect(first).toBeNull();
	const a = agent.returned({
		at: HOUR,
		awayMs: HOUR,
		lines: [{ text: "一つ目", refs: ["m2"] }],
	})!;
	const b = agent.returned({
		at: 2 * HOUR,
		awayMs: HOUR,
		lines: [{ text: "二つ目", refs: ["m3"] }],
	})!;
	const items = agent.view().items;
	expect(items.find((i) => i.id === a.id)?.status).toBe("dropped");
	expect(items.find((i) => i.id === b.id)?.status).toBe("open");
	// Forgetting what it rests on drops it.
	agent.forget(["m3"]);
	expect(agent.view().items.find((i) => i.id === b.id)).toBeUndefined();
});

test("a reply after the welcome back does not tell its notes as finished meanwhile again", async () => {
	const { agent } = setup();
	agent.returned({
		at: 2 * HOUR,
		awayMs: 2 * HOUR,
		lines: [{ text: "起動スクリプトの調査ができた", refs: ["m9", "note:n1"] }],
	});
	const out = await agent.step(
		2 * HOUR,
		() => ({ busy: false }),
		new AbortController().signal,
	);
	const line = speaks(out.tickets)[0]!;
	agent.recordDelivery({
		ticketId: line.id,
		at: 2 * HOUR,
		status: "succeeded",
	});
	agent.observe({ id: "u2", who: "user", text: "ただいま", at: 2 * HOUR + 1 });
	const state = (now: number) =>
		agendaReplyMessages({
			agent,
			now,
			clock: "2026-12-04T21:50:00+09:00",
			notes,
			known: [],
		} as unknown as Parameters<typeof agendaReplyMessages>[0])
			.map((x) => x.content)
			.join("\n");
	expect(state(2 * HOUR + 2)).not.toContain('"finishedMeanwhile":[{');
});

test("without a welcome back, a reply after a while tells the note finished meanwhile", () => {
	const { agent } = setup();
	agent.observe({ id: "u2", who: "user", text: "ただいま", at: 2 * HOUR + 1 });
	const text = agendaReplyMessages({
		agent,
		now: 2 * HOUR + 2,
		clock: "2026-12-04T21:50:00+09:00",
		notes,
		known: [],
	} as unknown as Parameters<typeof agendaReplyMessages>[0])
		.map((x) => x.content)
		.join("\n");
	expect(text).toContain('"finishedMeanwhile":[{');
});

test("the user's words before the welcome back is said leave it to the reply", () => {
	const { agent } = setup();
	const item = agent.returned({
		at: HOUR,
		awayMs: HOUR,
		lines: [{ text: "伝えたこと", refs: ["m1"] }],
	})!;
	agent.observe({ id: "u2", who: "user", text: "ただいま", at: HOUR + 1 });
	expect(agent.view().items.find((i) => i.id === item.id)?.status).toBe(
		"dropped",
	);
});
