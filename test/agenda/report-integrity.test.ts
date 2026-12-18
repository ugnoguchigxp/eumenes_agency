import { expect, test } from "bun:test";
import {
	agendaReplyMessages,
	createAgendaAgent,
	createAgendaReplyTools,
	type AgendaSnapshot,
	type NoteRef,
	READ_NOTE,
	SHOW_NOTE,
} from "../../src/agenda/index.ts";

const memo = (id: string, source: string): NoteRef => ({
	id,
	at: 10,
	title: id + "の表題",
	summary: id + "の要旨",
	refs: [source],
});
const notes = [memo("秘匿", "original"), memo("残す", "other")];
const make = (restore?: AgendaSnapshot) =>
	createAgendaAgent({
		startedAt: 0,
		notes: () => (restore ? notes : []),
		llm: {
			async complete() {
				throw Error("no inference");
			},
		},
		...(restore && { restore }),
	});
const call = (name: string, id: string) => ({
	id: "c" + id,
	name,
	arguments: JSON.stringify({ id }),
});
function tools(agent: ReturnType<typeof make>) {
	return createAgendaReplyTools({
		agent,
		now: () => 10,
		read: (id) => ({ id, title: id + "の表題", markdown: id + "の本文" }),
	});
}
const signal = new AbortController().signal;
async function started() {
	const agent = make();
	agent.observe({ id: "original", who: "user", text: "各地を比較", at: 0 });
	agent.requestResearch({
		text: "京都の日帰り旅行で使える土曜の最終バスの時刻",
		at: 1,
		requested: false,
	});
	const issued = await agent.step(2, () => ({ busy: true }), signal);
	const ticket = issued.tickets[0]!;
	expect(ticket.kind).toBe("research");
	return { agent, ticket };
}
async function finished() {
	const { agent, ticket } = await started();
	agent.researchReturned({
		ticketId: ticket.id,
		at: 10,
		status: "succeeded",
		note: notes[0]!,
	});
	return { agent, ticket };
}
test("forget protects the next reply input including tool results before and after restart", async () => {
	const { agent } = await finished();
	agent.observe({ id: "other", who: "user", text: "もう一件", at: 12 });
	const port = tools(agent);
	const sent = call(READ_NOTE, "秘匿");
	const result = await port.call(sent, signal);
	expect(result.content).toContain("秘匿の本文");
	agent.observe({
		id: "reply",
		who: "reply",
		text: "秘匿の引用",
		at: 20,
		calls: [{ ...sent, ...result }],
	});
	agent.forget(["original"]);
	for (const a of [agent, make(agent.snapshot(30))]) {
		const input = JSON.stringify(
			agendaReplyMessages({ agent: a, notes, known: [], clock: null, now: 30 }),
		);
		expect(input).not.toContain("秘匿");
		expect(input).toContain("残すの表題");
		expect((await tools(a).call(sent, signal)).content).not.toContain("秘匿");
	}
});
test("a shared utterance and overlapping wording do not merge independent destinations", async () => {
	const { agent, ticket } = await started();
	const second = agent.requestResearch({
		text: "大阪の日帰り旅行で使える土曜の最終バスの時刻",
		at: 4,
	});
	expect(second).toMatchObject({ queued: true });
	expect(agent.view().items).toHaveLength(2);
	agent.researchReturned({
		ticketId: ticket.id,
		at: 10,
		status: "succeeded",
		note: notes[0]!,
	});
	const next = await agent.step(12, () => ({ busy: true }), signal);
	const t = next.tickets[0]!;
	if (t.kind !== "research") throw Error();
	expect(t.text).toContain("大阪");
	agent.researchReturned({
		ticketId: t.id,
		at: 15,
		status: "succeeded",
		note: notes[1]!,
	});
	expect(
		agent
			.view()
			.items.filter((i) => i.kind === "talk")
			.map((i) => i.noteId),
	).toEqual(["秘匿", "残す"]);
});
for (const tool of [READ_NOTE, SHOW_NOTE])
	test(tool + " and a matching phrase do not settle a promise", async () => {
		const { agent } = await finished();
		await tools(agent).call(call(tool, "秘匿"), signal);
		agent.noteUsed("秘匿", 15);
		expect(make(agent.snapshot(30)).view().items).toMatchObject([
			{ status: "open", noteId: "秘匿", promised: true },
		]);
	});

test("the same active request retains the ticket, an expired request id cannot take it over", async () => {
	const { agent, ticket } = await started();
	if (ticket.kind !== "research") throw Error();
	expect(agent.requestResearch({ text: ticket.text, at: 3 })).toMatchObject({
		running: true,
		item: { id: ticket.itemId },
	});
	expect(
		agent.requestResearch({
			text: ticket.text,
			at: 4,
			reuseRequestId: "invalid",
		}),
	).toEqual({ rejected: "stale_request" });
	expect(agent.view().items).toHaveLength(1);
});

test("in-flight read stops before a second call when its source is forgotten", async () => {
	const { runRespond } = await import("../../src/index.ts");
	const { agent } = await finished();
	const port = tools(agent);
	let count = 0;
	await expect(
		runRespond({
			messages: [{ role: "system", content: "test" }],
			chat: {
				async complete() {
					count++;
					return { text: "", toolCalls: [call(READ_NOTE, "秘匿")] };
				},
			},
			tools: {
				...port,
				async call(c, s) {
					const result = await port.call(c, s);
					agent.forget(["original"]);
					return result;
				},
			},
			signal,
			emotion: false,
			onDelta: () => {},
		}),
	).rejects.toThrow("agenda_sources_changed");
	expect(count).toBe(1);
});

test("a receipt has to match the request, result, revision and the adopted message", async () => {
	const { agent } = await finished();
	const ref = agent.view().items.find((i) => i.report)!.report!;
	const restored = make(agent.snapshot(100));
	for (const wrong of [
		{ requestId: "x" },
		{ resultRef: "note:other" },
		{ resultRevision: "new" },
	]) {
		expect(restored.commitReports("m1", [{ ...ref, ...wrong }], 101)).toBe(
			false,
		);
	}
	expect(restored.commitReports("", [ref], 102)).toBe(false);
	expect(restored.snapshot(103).items).toHaveLength(1);
	expect(restored.commitReports("m1", [ref], 104)).toBe(true);
	expect(make(restored.snapshot(105)).view().items).toHaveLength(0);
});

test("streaming adapters can finalize a report in one call without disclosing internal references", async () => {
	const { runRespond } = await import("../../src/index.ts");
	const { agent } = await finished();
	const port = tools(agent);
	const ref = port.pendingReports![0]!;
	let said = "";
	const answer = (resultRevision: string) =>
		runRespond({
			messages: [{ role: "system", content: "test" }],
			tools: port,
			signal,
			emotion: false,
			onDelta: (s) => {
				said += s;
			},
			chat: {
				async complete(req) {
					expect(req.tools.some((t) => t.name === "report_results")).toBe(true);
					return {
						text: "",
						toolCalls: [
							{
								name: "report_results",
								id: "end",
								arguments: JSON.stringify({
									text: "最終の時刻を確認できました。",
									reportRefs: [{ ...ref, resultRevision }],
								}),
							},
						],
					};
				},
			},
		});
	await expect(answer("stale")).rejects.toThrow();
	expect(said).toBe("");
	const result = await answer(ref.resultRevision);
	expect(result.reportRefs).toEqual([ref]);
	expect(said).toBe("最終の時刻を確認できました。");
	expect(agent.view().items.some((i) => i.report)).toBe(true);
});

test("a finding is a low priority opportunity with source references, never a request or durable promise", () => {
	const agent = make();
	expect(agent.offerFinding([], 1)).toBeNull();
	const id = agent.offerFinding(["memory:a"], 2);
	expect(id).toBeTruthy();
	expect(agent.view().items).toEqual([
		expect.objectContaining({
			id,
			kind: "talk",
			requested: false,
			promised: false,
			refs: ["memory:a"],
		}),
	]);
	expect(agent.snapshot(3).items).toHaveLength(0);
	agent.forget(["memory:a"]);
	expect(agent.view().items).toHaveLength(0);
	expect(agent.offerFinding(["memory:a"], 4)).toBeNull();
});
