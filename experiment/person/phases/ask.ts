import type { LunaClient } from "../luna.ts";
import type { PersonStore } from "../store.ts";
import {
	askDraftOutputSchema,
	type DriveEvent,
	type InterestNode,
	type PersonConfig,
} from "../types.ts";

export interface AskPhaseResult {
	readonly createdAsks: number;
	readonly proposedDev: boolean;
	readonly reason: string;
}

/**
 * [ask] phase: pre-creates user-facing questions, proactive request drafts,
 * noteworthy share drafts, and optional code-development permission proposals.
 */
export async function runAskPhase(input: {
	readonly store: PersonStore;
	readonly luna: LunaClient;
	readonly config: PersonConfig;
	readonly goal: string;
	readonly userFocus: string;
	readonly targetInterest: InterestNode | null;
	readonly emit: (event: DriveEvent) => void;
	readonly signal: AbortSignal;
	readonly now: () => number;
}): Promise<AskPhaseResult> {
	input.signal.throwIfAborted();
	const t = input.now();
	const userMems = input.store.userMemories(12);
	const selfMems = input.store.selfMemories(10);
	const chat = input.store.recentChat(8);
	const wiki = input.store.listWiki().slice(0, 8);
	const existingAsks = input.store.listAsks().slice(-12);
	const droppedRecentAsks = existingAsks
		.filter((a) => a.status === "dropped" && a.decisionReason)
		.slice(-4);
	const devProposals = input.store.listDevProposals().slice(-10);
	const openUnknowns = input.store.openUnknowns(6);

	const res = await input.luna.completeStructured(
		{
			layer: "ask",
			effort: input.config.driveEffort,
			instructions: [
				"あなたは自律エージェントの [ask]（ユーザーへの問いかけ・提案の事前作成）フェーズです。",
				"今すぐ直接話しかけるのではなく、上層の執事（Executive）が適切な間合いで届ける候補（draft）を事前に用意します。",
				"- drafts の kind:",
				"  - question: 「今日は何を話したいですか？」「何かありますか？」のような漠然とした受け身の問いや、退屈なA/B二択は避け、openUserUnknowns や会話・興味に沿った具体的で答えやすい1つの質問にする",
				"  - proposal: ユーザーのために先に作っておいた具体的なリクエスト案・次にやってよいかの提案",
				"  - share: recentWiki に新しい調査結果があれば、ユーザーの研究・関心に結びつけて「これについてどう思いますか？」のように会話が続く自然な一言・問いかけにする（origin に忠実）",
				"- 裏の思考はユーザーより速く進みがちなので、必ず直近の会話の言葉・関心へ橋渡しする1論点だけに絞り、未導入の専門略語は一言で噛み砕く。",
				"- userMemories / selfMemories で「関心がない」と明言された話題は絶対に出しません。",
				"- droppedRecentAsks に却下理由があれば同じ内容や言い回しを繰り返さず、別の切り口・具体的な話題に切り替える。",
				"- コードの作成・実行を伴う開発を試したい場合だけ devProposal を記入します（承認されるまで実行されません）。不要なら null にします。",
				"- existingAsks や rejected 済みの devProposals と重複する内容は避けます。不要なら空配列にして構いません。",
			].join("\n"),
			prompt: JSON.stringify(
				{
					goal: input.goal,
					userFocus: input.userFocus,
					targetInterest: input.targetInterest
						? {
								id: input.targetInterest.id,
								axis: input.targetInterest.axis,
								topic: input.targetInterest.topic,
							}
						: null,
					userMemories: userMems.map((m) => ({
						origin: m.origin,
						text: m.text,
					})),
					selfMemories: selfMems.map((m) => ({
						origin: m.origin,
						text: m.text,
					})),
					openUserUnknowns: openUnknowns.map((u) => ({
						id: u.id,
						topic: u.topic,
						question: u.question,
						why: u.why,
					})),
					recentChat: chat.map((c) => ({
						role: c.role,
						text: c.text.slice(0, 260),
					})),
					recentWiki: wiki.map((w) => ({
						id: w.id,
						title: w.title,
						origins: w.origins,
						summary: w.summary,
					})),
					existingAsks: existingAsks.map((a) => ({
						status: a.status,
						kind: a.kind,
						topic: a.topic,
						text: a.text.slice(0, 120),
					})),
					droppedRecentAsks: droppedRecentAsks.map((a) => ({
						kind: a.kind,
						topic: a.topic,
						reason: a.decisionReason,
					})),
					devProposals: devProposals.map((p) => ({
						id: p.id,
						status: p.status,
						title: p.title,
						...(p.decisionReason ? { reason: p.decisionReason } : {}),
					})),
				},
				null,
				2,
			),
			schema: askDraftOutputSchema,
			schemaName: "ask_draft_output",
			maxOutputTokens: 700,
		},
		input.signal,
	);

	let createdAsks = 0;
	for (const d of res.value.drafts) {
		const out = input.store.enqueueAsk({
			kind: d.kind,
			topic: d.topic,
			text: d.text,
			whyForUser: d.whyForUser,
			origin: d.origin,
			refs: d.refs,
			interestId: input.targetInterest?.id ?? null,
			at: t,
		});
		if (out.created && out.ask) {
			createdAsks++;
			input.emit({
				type: "ask_created",
				at: t,
				id: out.ask.id,
				kind: out.ask.kind,
				topic: out.ask.topic,
				text: out.ask.text,
			});
		}
	}

	let proposedDev = false;
	if (res.value.devProposal) {
		const dp = res.value.devProposal;
		const propRes = input.store.proposeDevelopment({
			title: dp.title,
			goal: dp.goal,
			plan: dp.plan,
			interestId: input.targetInterest?.id ?? null,
			at: t,
		});
		if (propRes.created && propRes.proposal) {
			proposedDev = true;
			input.emit({
				type: "dev_proposed",
				at: t,
				id: propRes.proposal.id,
				title: propRes.proposal.title,
				goal: propRes.proposal.goal,
			});
			const askRes = input.store.enqueueAsk({
				kind: "proposal",
				topic: `開発許可: ${propRes.proposal.title}`,
				text: `${propRes.proposal.title} — ${propRes.proposal.goal}`,
				whyForUser: propRes.proposal.plan || propRes.proposal.goal,
				origin: "hypothesis",
				refs: [`dev:${propRes.proposal.id}`],
				interestId: input.targetInterest?.id ?? null,
				proposalId: propRes.proposal.id,
				at: t,
			});
			if (askRes.created && askRes.ask) {
				createdAsks++;
				input.emit({
					type: "ask_created",
					at: t,
					id: askRes.ask.id,
					kind: askRes.ask.kind,
					topic: askRes.ask.topic,
					text: askRes.ask.text,
				});
			}
		}
	}

	input.emit({
		type: "drive_stage",
		at: t,
		stage: "ask",
		summary: `draft +${createdAsks}${proposedDev ? " / devProposal +1" : ""}${res.value.reason ? ` — ${res.value.reason.slice(0, 65)}` : ""}`,
	});
	return { createdAsks, proposedDev, reason: res.value.reason };
}
