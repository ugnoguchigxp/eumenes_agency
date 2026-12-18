import type { DevelopmentReport, NoteRef } from "./contracts.ts";
import type { ReportRef } from "../contracts/ports.ts";
import { resultRef, sameResult } from "./evidence.ts";

const outcomes = {
	passed: "合格",
	failed: "不合格",
	not_run: "未実行",
	unknown: "実行状況は不明",
};

export function developmentReportText(
	note: NoteRef & { development: DevelopmentReport },
) {
	const { checks, work, remaining } = note.development;
	const verification = checks.map(({ scope, status, source }) => {
		const attribution = source === "assignee" ? "（担当の報告）" : "";
		return `${scope}は${outcomes[status]}${attribution}`;
	});
	const sentence = (value: string) =>
		/[。！？.!?]$/u.test(value) ? value : value + "。";
	return [
		sentence(work),
		sentence(verification.join("、")),
		...remaining.map(sentence),
	].join("");
}

export function formatDevelopmentReports(
	notes: readonly NoteRef[],
	refs: readonly ReportRef[],
): ((selected: readonly ReportRef[], draft: string) => string) | undefined {
	const work = (ref: ReportRef) =>
		notes.find(
			(note) =>
				note.development && sameResult(ref, resultRef(ref.requestId, note)),
		);
	if (!refs.some(work)) return undefined;
	return (selected, draft) => {
		const reports = selected.flatMap((ref) => {
			const note = work(ref);
			return note?.development
				? [developmentReportText({ ...note, development: note.development })]
				: [];
		});
		if (reports.length !== selected.length) reports.unshift(draft);
		return reports.filter(Boolean).join("\n");
	};
}
