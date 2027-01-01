import { z } from "zod";
import { sameResult } from "../../src/agenda/evidence.ts";
import type { PersonStore } from "./store.ts";
import type { AskDraft, ChatTurn } from "./types.ts";

export function followup(
	question: ChatTurn | null,
	reports: readonly AskDraft[],
) {
	// Use the short, immutable draft ID as the model's selector. It cannot
	// construct a new result reference or close a report from its prose.
	const schema = z.strictObject({
		reply: z.string(),
		...(question
			? { answer: z.enum(["answered", "declined", "deferred", "unrelated"]) }
			: {}),
		...(reports.length ? { reportId: z.string().nullable() } : {}),
	});
	return {
		schema,
		context: {
			...(question
				? {
						pendingQuestion: {
							text: question.text,
							proposalId: question.proposalId,
						},
					}
				: {}),
			...(reports.length
				? { pendingReports: reports.map((a) => ({ id: a.id, text: a.text })) }
				: {}),
		},
		instructions: [
			...(question
				? [
						"pendingQuestion に対する今回の本人の返事を answer で回答、辞退、保留、無関係に分類。無関係なら質問を重ねない。許可・却下には専用ツールが必要。",
					]
				: []),
			...(reports.length
				? [
						"今回伝えるべき結果があれば reportId にその候補IDを指定。確定した報告本文を自動で先頭に付けるので reply に重ねて書かない。関係がなければ null。",
					]
				: []),
		].join("\n"),
		parse(text: string, store: PersonStore, user: ChatTurn) {
			const value = schema.parse(JSON.parse(text));
			const selected = reports.find((a) => a.id === value.reportId);
			const report = selected?.report;
			const active =
				report &&
				store
					.draftAsks()
					.find(
						(a) =>
							a.id === selected.id && a.report && sameResult(report, a.report),
					);
			const resolution: ChatTurn["resolution"] =
				question &&
				(value.answer === "answered" ||
					value.answer === "declined" ||
					value.answer === "deferred")
					? {
							questionTurnId: question.id,
							replyTurnId: user.id,
							status: value.answer,
						}
					: undefined;
			return {
				reply: [active?.text, value.reply.trim()].filter(Boolean).join("\n"),
				active,
				resolution,
			};
		},
	};
}
