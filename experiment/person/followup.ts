import { z } from "zod";
import { sameResult } from "../../src/agenda/evidence.ts";
import { accept } from "./research.ts";
import type { PersonStore } from "./store.ts";
import type { AskDraft, ChatTurn } from "./types.ts";

export function followup(
	question: ChatTurn | null,
	reports: readonly AskDraft[],
	awaitingReturn = false,
	delegateWeb = false,
) {
	const canExtend = delegateWeb && reports.some(canExtendReport);
	// Use the short, immutable draft ID as the model's selector. It cannot
	// construct a new result reference or close a report from its prose.
	const schema = z.strictObject({
		// Select the completed result before writing any new text about it.
		...(reports.length ? { reportId: z.string().nullable() } : {}),
		...(canExtend
			? {
					additionalCheck: z
						.strictObject({ goal: z.string(), quote: z.string() })
						.nullable()
						.prefault(null),
				}
			: {}),
		reply: z.string(),
		...(awaitingReturn ? { returned: z.boolean().prefault(false) } : {}),
		...(question
			? { answer: z.enum(["answered", "declined", "deferred", "unrelated"]) }
			: {}),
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
				? {
						pendingReports: reports.map((a) => ({
							id: a.id,
							state: "completed",
							// Selection needs the assignment, not the unconfirmed answer.
							goal: a.request?.goal ?? a.topic,
							requestId: a.request?.id,
							notify: a.request?.notify,
						})),
					}
				: {}),
		},
		instructions: [
			...(awaitingReturn
				? ["離席から戻ったと本人の今回の発言で確認できた時だけ returned=true。"]
				: []),
			...(question
				? [
						"pendingQuestion に対する今回の本人の返事を answer で回答、辞退、保留、無関係に分類。無関係なら質問を重ねない。許可・却下には専用ツールが必要。",
					]
				: []),
			...(reports.length
				? [
						"pendingReports は調査終了・未報告。履歴の『調査中』よりこの状態を優先。reportId は原則 null。今回の本人発言がその調査の続きや結果の問い合わせなら該当ID。話題が変わったら結びつけず null。asked は結果を尋ねられた時、return は本人が戻った時だけ。取消・訂正は requestId を resumeId に使う。",
						"選んだ報告は自動で先頭に付く。reply は追加の用件だけ。選ばなかった調査には触れず、完了分の内容・進捗は書かない。追加がなければ空文字。完了した範囲を再調査しない。",
					]
				: []),
			...(canExtend
				? [
						"完了報告への補足で新しい比較や未確認の主張が出たら、疑問形でなくても additionalCheck に追加分だけの公開調査 goal と今回の原文 quote を入れる。区切りが曖昧な名前は原表記を残し、列挙の可能性も goal に書く。検索不要、根拠十分、結果だけの問い合わせ、報告未選択、request_research 使用時は null。通知指定や訂正はツールを使う。調査の案内は自動。reply で調査を約束しない。別件がなければ空文字。",
					]
				: []),
		].join("\n"),
		parse(
			text: string,
			store: PersonStore,
			user: ChatTurn,
			usedResearchTool: boolean,
		) {
			const value = schema.parse(JSON.parse(text));
			const selected = reports.find((a) => a.id === value.reportId);
			if (value.returned) store.confirmReturn(user.id);
			const report =
				selected?.request?.notify === "return" &&
				!selected.request.returned &&
				!value.returned
					? undefined
					: selected?.report;
			const active =
				report &&
				store
					.draftAsks()
					.find(
						(a) =>
							a.id === selected?.id && a.report && sameResult(report, a.report),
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
			let status: string | undefined;
			let extra = value.reply.trim();
			if (
				active &&
				canExtendReport(active) &&
				value.additionalCheck &&
				!usedResearchTool
			) {
				// Keep selection, current-revision check and enqueue synchronous.
				try {
					const job = accept(
						store,
						user,
						{ ...value.additionalCheck, web: true },
						delegateWeb,
					);
					if ("delegatedTo" in job) {
						status = "追加の点は公開資料を確認してお伝えします。";
						extra ||= status;
					}
				} catch {
					status = "追加の調査は登録できませんでした。";
					extra = status;
				}
			}
			return {
				reply: [active?.text, extra].filter(Boolean).join("\n"),
				status,
				active,
				resolution,
			};
		},
	};
}

function canExtendReport(report: AskDraft) {
	return report.request?.web && report.request.notify === "completion";
}
