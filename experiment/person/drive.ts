import type { LunaClient } from "./luna.ts";
import { runAskPhase } from "./phases/ask.ts";
import { runCuriosityPhase } from "./phases/curiosity.ts";
import { runDevPhase } from "./phases/dev.ts";
import { runKnowledgePhase } from "./phases/knowledge.ts";
import { runMemoryPhase } from "./phases/memory.ts";
import { runThinkPhase } from "./phases/think.ts";
import type { Sandbox } from "./sandbox.ts";
import type { PersonStore } from "./store.ts";
import type { DriveEvent, PersonConfig } from "./types.ts";
import type { FetchLike } from "./web.ts";

const MAX_RECENT_QUERIES = 30;

export interface DriveEngine {
	step(signal: AbortSignal): Promise<{
		readonly rested: boolean;
		readonly aborted: boolean;
		readonly rounds: number;
		readonly thought: string;
	}>;
	readonly recentQueries: readonly string[];
	readonly recentActions: readonly string[];
}

/**
 * Coordinates the separated Drive phases:
 *   [memory] -> [think] -> [curiosity | knowledge | ask | dev | rest]
 *
 * Only [dev] can write/execute sandbox code, and it runs strictly when a
 * user-approved DevProposal exists.
 */
export function createDriveEngine(input: {
	readonly store: PersonStore;
	readonly sandbox: Sandbox;
	readonly luna: LunaClient;
	readonly config: PersonConfig;
	readonly emit: (event: DriveEvent) => void;
	readonly onAskCreated?: () => void;
	readonly shouldDraftAsk?: () => boolean;
	readonly getUnansweredProactive?: () => number;
	readonly fetcher?: FetchLike;
	readonly now?: () => number;
}): DriveEngine {
	const now = input.now ?? (() => Date.now());
	const recentQueries: string[] = [];
	const recentActions: string[] = [];
	const recentMainStages: string[] = [];
	let lastConsolidatedAt = 0;
	let activitySeq = 0;
	let lastConsolidatedActivitySeq = 0;
	let consecutiveKnowledge = 0;
	let lastSeenUserChatAt = 0;

	const stageMix = (): Record<string, number> => {
		const counts: Record<string, number> = {};
		for (const s of recentMainStages) counts[s] = (counts[s] ?? 0) + 1;
		return counts;
	};

	const rememberMainStage = (stage: string) => {
		recentMainStages.push(stage);
		if (recentMainStages.length > 8) recentMainStages.shift();
	};

	const emitWithHook = (event: DriveEvent) => {
		input.emit(event);
		if (event.type === "ask_created") input.onAskCreated?.();
	};

	const rememberAction = (line: string) => {
		recentActions.push(line);
		if (recentActions.length > 20) recentActions.shift();
		if (
			!line.startsWith("[memory]") &&
			!line.startsWith("[rest]") &&
			!line.startsWith("[think]")
		) {
			activitySeq++;
		}
	};

	const rememberQuery = (q: string) => {
		recentQueries.push(q);
		if (recentQueries.length > MAX_RECENT_QUERIES) recentQueries.shift();
	};

	return {
		recentQueries,
		recentActions,

		async step(signal) {
			const hasApprovedDev = input.store
				.listDevProposals()
				.some((p) => p.status === "approved");

			const latestUserChatAt =
				[...input.store.recentChat(8)].reverse().find((c) => c.role === "user")
					?.at ?? 0;
			if (latestUserChatAt > lastSeenUserChatAt) {
				lastSeenUserChatAt = latestUserChatAt;
				consecutiveKnowledge = 0;
			}

			input.emit({
				type: "drive_start",
				at: now(),
				interestId: null,
				topic: hasApprovedDev ? "承認済み開発あり" : null,
			});

			let rounds = 0;
			let rested = false;
			let finalThought = "";

			try {
				// 1. [memory] — record user & self facts from new chat/wiki/activity.
				const snapshotActivitySeq = activitySeq;
				const memRes = await runMemoryPhase({
					store: input.store,
					luna: input.luna,
					config: input.config,
					recentActions,
					lastConsolidatedAt,
					activitySeq: snapshotActivitySeq,
					lastConsolidatedActivitySeq,
					emit: emitWithHook,
					signal,
					now,
				});
				if (!memRes.skipped) {
					rounds++;
					lastConsolidatedAt = now();
					lastConsolidatedActivitySeq = snapshotActivitySeq;
					rememberAction(`[memory] ${memRes.summary}`);
				}

				signal.throwIfAborted();

				// 2. [think] — pick the next focused phase using both user & self memories.
				const sandboxFiles = input.sandbox.list().slice(0, 12);
				const unansweredProactive = input.getUnansweredProactive?.() ?? 0;
				const { decision, targetInterest, targetKnowledgeUnknown } =
					await runThinkPhase({
						store: input.store,
						luna: input.luna,
						config: input.config,
						recentActions,
						recentStageMix: stageMix(),
						unansweredProactive,
						sandboxFiles,
						emit: emitWithHook,
						signal,
						now,
					});
				rounds++;
				finalThought = decision.thought;

				// Code guards:
				// - Never enter [dev] without an approved proposal.
				// - Enforce balanced Drive mix so [knowledge] cannot dominate (cap consecutive & rolling window).
				const stillHasApprovedDev = input.store
					.listDevProposals()
					.some((p) => p.status === "approved");
				const canDraftAsk = input.shouldDraftAsk
					? input.shouldDraftAsk()
					: input.store.draftAsks().length < 2;
				const untriagedCount = input.store.listKnowledgeUnknowns([
					"open",
				]).length;
				const knowledgeInLast5 = recentMainStages
					.slice(-5)
					.filter((s) => s === "knowledge").length;
				let chosen =
					decision.nextAction === "dev" && !stillHasApprovedDev
						? "ask"
						: decision.nextAction;

				if (decision.nextAction === "dev" && !stillHasApprovedDev) {
					rememberAction("[think] dev -> ask (approval required)");
				} else if (
					chosen === "knowledge" &&
					(consecutiveKnowledge >= 2 ||
						knowledgeInLast5 >= 3 ||
						(consecutiveKnowledge >= 1 && untriagedCount >= 2))
				) {
					if (untriagedCount > 0) {
						chosen = "curiosity";
					} else if (
						canDraftAsk &&
						consecutiveKnowledge >= 2 &&
						recentMainStages.at(-1) !== "ask"
					) {
						chosen = "ask";
					} else if (!recentMainStages.slice(-3).includes("curiosity")) {
						chosen = "curiosity";
					} else {
						chosen = "rest";
					}
					rememberAction(`[think] knowledge balance -> ${chosen}`);
				}

				if (chosen !== "knowledge") {
					consecutiveKnowledge = 0;
				}
				rememberMainStage(chosen);

				signal.throwIfAborted();

				// 3. Dispatch to the chosen specialized phase.
				switch (chosen) {
					case "curiosity": {
						const curRes = await runCuriosityPhase({
							store: input.store,
							luna: input.luna,
							config: input.config,
							goal: decision.goal,
							userFocus: decision.userFocus,
							sandboxFiles,
							emit: emitWithHook,
							signal,
							now,
						});
						rounds++;
						rememberAction(
							`[curiosity] +${curRes.spawned} / upd ${curRes.updated} / pursue +${curRes.pursued} / dismiss +${curRes.dismissed}`,
						);
						break;
					}
					case "knowledge": {
						consecutiveKnowledge++;
						const knowRes = await runKnowledgePhase({
							store: input.store,
							sandbox: input.sandbox,
							luna: input.luna,
							config: input.config,
							goal: decision.goal,
							userFocus: decision.userFocus,
							targetInterest,
							targetKnowledgeUnknown,
							recentQueries,
							rememberQuery,
							rememberAction,
							emit: emitWithHook,
							signal,
							...(input.fetcher ? { fetcher: input.fetcher } : {}),
							now,
						});
						rounds += knowRes.rounds;
						if (knowRes.thought) finalThought = knowRes.thought;
						// Immediately turn novel research into a conversational [ask] draft when allowed.
						// Do NOT reset consecutiveKnowledge here — only main non-knowledge steps or user turns do.
						if (knowRes.madeNovelChange && !signal.aborted && canDraftAsk) {
							const askRes = await runAskPhase({
								store: input.store,
								luna: input.luna,
								config: input.config,
								goal: "いま調べた内容をユーザーの研究・関心につなげて、会話を前に進める自然な一言・問いかけを1件作成する",
								userFocus: decision.userFocus,
								targetInterest,
								emit: emitWithHook,
								signal,
								now,
							});
							rounds++;
							rememberAction(
								`[ask] post-knowledge draft +${askRes.createdAsks}${askRes.proposedDev ? " / devProposal +1" : ""}`,
							);
						}
						break;
					}
					case "ask": {
						const askRes = await runAskPhase({
							store: input.store,
							luna: input.luna,
							config: input.config,
							goal: decision.goal,
							userFocus: decision.userFocus,
							targetInterest,
							emit: emitWithHook,
							signal,
							now,
						});
						rounds++;
						rememberAction(
							`[ask] draft +${askRes.createdAsks}${askRes.proposedDev ? " / devProposal +1" : ""}`,
						);
						break;
					}
					case "dev": {
						const devRes = await runDevPhase({
							store: input.store,
							sandbox: input.sandbox,
							luna: input.luna,
							config: input.config,
							rememberAction,
							emit: emitWithHook,
							signal,
							now,
						});
						rounds += devRes.rounds;
						break;
					}
					case "rest": {
						rested = true;
						rememberAction(`[rest] ${decision.goal || "一休み"}`);
						break;
					}
				}

				input.emit({
					type: "drive_done",
					at: now(),
					rested,
					aborted: false,
					rounds,
				});
				return { rested, aborted: false, rounds, thought: finalThought };
			} catch (error) {
				if (
					signal.aborted ||
					(error instanceof Error && error.name === "AbortError")
				) {
					input.emit({
						type: "drive_done",
						at: now(),
						rested: false,
						aborted: true,
						rounds,
					});
					return {
						rested: false,
						aborted: true,
						rounds,
						thought: finalThought,
					};
				}
				throw error;
			}
		},
	};
}
