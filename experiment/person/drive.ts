import type { LunaClient } from "./luna.ts";
import { isFindingShare, localEvidenceRefs, markReady } from "./turn.ts";
import { runAskPhase } from "./phases/ask.ts";
import { runCuriosityPhase } from "./phases/curiosity.ts";
import { authorized } from "./approval.ts";
import { runKnowledgePhase } from "./phases/knowledge.ts";
import { createMemoryAgent } from "./phases/memory.ts";
import { runThinkPhase } from "./phases/think.ts";
import type { Sandbox } from "./sandbox.ts";
import type { PersonStore } from "./store.ts";
import type {
	AskDraft,
	DriveEvent,
	GatheredEvidence,
	PersonConfig,
} from "./types.ts";
import type { FetchLike } from "./web.ts";

const MAX_RECENT_QUERIES = 30;

export interface DriveEngine {
	readonly memory: ReturnType<typeof createMemoryAgent>;
	step(signal: AbortSignal): Promise<{
		readonly rested: boolean;
		readonly nextThinkInSec?: number;
		readonly aborted: boolean;
		readonly rounds: number;
		readonly thought: string;
	}>;
	readonly recentQueries: readonly string[];
	readonly recentActions: readonly string[];
}

/**
 * Coordinates the separated Drive phases:
 *   [memory] runs independently of [think] -> [curiosity | knowledge | ask | dev | rest]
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
	let activitySeq = 0;
	let consecutiveKnowledge = 0;
	let consecutiveCuriosity = 0;
	let lastUser: string | null = null;
	let askAttempts = 0;
	let lastSpeech: string | undefined;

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
		if (event.type === "dev_completed") activitySeq++;
	};

	const rememberAction = (line: string) => {
		recentActions.push(line);
		if (recentActions.length > 20) recentActions.shift();
	};

	const rememberQuery = (q: string) => {
		recentQueries.push(q);
		if (recentQueries.length > MAX_RECENT_QUERIES) recentQueries.shift();
	};

	const memory = createMemoryAgent({
		store: input.store,
		luna: input.luna,
		config: input.config,
		emit: input.emit,
		now,
		recentActions,
		activity: () => activitySeq,
		onSummary: (summary) => rememberAction(`[memory] ${summary}`),
	});

	return {
		memory,
		recentQueries,
		recentActions,

		async step(signal) {
			const hasApprovedDev = input.store
				.listDevProposals()
				.some((p) => authorized(p, input.sandbox.dir, now()));

			const last = input.store.recentChat(1)[0];
			if (last?.role === "proactive" && last.id !== lastSpeech) {
				askAttempts = 0;
				lastSpeech = last.id;
			}
			const user = input.store.latestUserId();
			if (user !== lastUser) {
				lastUser = user;
				askAttempts = 0;
				consecutiveKnowledge = 0;
				consecutiveCuriosity = 0;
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
				signal.throwIfAborted();
				// Think has the latest chat even while the memory agent is busy.
				memory.request();
				const sandboxFiles = input.sandbox.list().slice(0, 12);
				const unansweredProactive = input.getUnansweredProactive?.() ?? 0;
				const speechBefore = input.store.speechRevision;
				const memoryBefore = input.store.memoryRevision;
				const askPressure =
					askAttempts > 0 || input.store.draftAsks().length > 0;
				const {
					decision,
					targetInterest,
					targetKnowledgeUnknown,
					research,
					simpleSpeech,
				} = await runThinkPhase({
					store: input.store,
					luna: input.luna,
					config: input.config,
					recentActions,
					recentStageMix: stageMix(),
					askPressure,
					unansweredProactive,
					sandboxFiles,
					workspace: input.sandbox.dir,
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
					.some((p) => authorized(p, input.sandbox.dir, now()));
				const canDraftAsk = input.shouldDraftAsk
					? input.shouldDraftAsk()
					: input.store.draftAsks().length < 2;
				const untriagedCount = input.store.listKnowledgeUnknowns([
					"open",
				]).length;
				const knowledgeInLast5 = recentMainStages
					.slice(-5)
					.filter((s) => s === "knowledge").length;
				const curiosityInLast5 = recentMainStages
					.slice(-5)
					.filter((s) => s === "curiosity").length;
				let chosen =
					decision.nextAction === "dev" && !stillHasApprovedDev
						? "ask"
						: decision.nextAction;

				if (decision.nextAction === "dev" && !stillHasApprovedDev) {
					rememberAction("[think] dev -> ask (approval required)");
				} else if (
					chosen === "knowledge" &&
					// A due user commitment has already been selected by Think.
					// The mix limit only balances discretionary exploration.
					!research &&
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
				} else if (
					chosen === "curiosity" &&
					untriagedCount === 0 &&
					(consecutiveCuriosity >= 2 || curiosityInLast5 >= 3)
				) {
					if (consecutiveKnowledge < 2 && knowledgeInLast5 < 3) {
						chosen = "knowledge";
					} else if (canDraftAsk && recentMainStages.at(-1) !== "ask") {
						chosen = "ask";
					} else {
						chosen = "rest";
					}
					rememberAction(`[think] curiosity balance -> ${chosen}`);
				}

				// An unresolved draft already has its own delivery path. Give a
				// specialist a second attempt, then yield until the next turn.
				if (
					chosen === "ask" &&
					(!canDraftAsk ||
						askAttempts >= 2 ||
						input.store.draftAsks().some(isFindingShare) ||
						(decision.nextAction === "ask" &&
							!decision.speech &&
							input.store.draftAsks().some((a) => !a.report && !a.proposalId)))
				) {
					chosen = "rest";
					askAttempts = 0;
					rememberAction("[rest] 問い直しを保留。別の具体的な行動を優先");
				}
				if (chosen !== "knowledge") {
					consecutiveKnowledge = 0;
				}
				if (chosen !== "curiosity") {
					consecutiveCuriosity = 0;
				}
				rememberMainStage(chosen);

				signal.throwIfAborted();

				// 3. Dispatch to the chosen specialized phase.
				switch (chosen) {
					case "curiosity": {
						consecutiveCuriosity++;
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
						let evidence: readonly GatheredEvidence[] =
							research?.evidence ?? [];
						const checkpoint = () => {
							if (!evidence.length) return;
							const tasks = input.store.research();
							if (research && !tasks.includes(research)) return;
							const retained = tasks.filter((r) =>
								research ? r !== research : !!r.userTurnId,
							);
							const work = research ?? {
								id: crypto.randomUUID(),
								goal: decision.goal,
							};
							input.store.saveResearch([
								...retained,
								{ ...work, evidence: evidence.slice(-4) },
							]);
						};
						signal.addEventListener("abort", checkpoint, { once: true });
						const knowRes = await runKnowledgePhase({
							store: input.store,
							sandbox: input.sandbox,
							sandboxFiles,
							luna: input.luna,
							config: input.config,
							goal: research
								? [research.goal, research.next].filter(Boolean).join("\n")
								: decision.goal,
							...(research ? { research } : {}),
							onEvidence: (items) => {
								evidence = items;
							},
							userFocus: decision.userFocus,
							targetInterest: research ? null : targetInterest,
							targetKnowledgeUnknown: research ? null : targetKnowledgeUnknown,
							recentQueries,
							rememberQuery,
							rememberAction,
							emit: emitWithHook,
							signal,
							...(input.fetcher ? { fetcher: input.fetcher } : {}),
							now,
						}).finally(() => signal.removeEventListener("abort", checkpoint));
						signal.throwIfAborted();
						rounds += knowRes.rounds;
						if (knowRes.madeNovelChange) askAttempts = 0;
						const note = knowRes.finding;
						const report = knowRes.progress;
						const contextId =
							research?.userTurnId ??
							(decision.initiative === "self" ? null : user);
						// Bind this outcome to the precise report returned by settlement.
						let reportAsk: AskDraft | null | undefined;
						if (research) {
							const { settle } = await import("./research.ts");
							signal.throwIfAborted();
							reportAsk = settle(
								input.store,
								research,
								evidence,
								now(),
								note,
								report,
							);
						}
						input.store.experience.record({
							at: now(),
							action: "knowledge",
							initiative: research?.userTurnId
								? "request"
								: (decision.initiative ?? "unknown"),
							goal: research?.goal ?? decision.goal,
							outcome:
								report?.status ??
								(knowRes.madeNovelChange
									? "advanced"
									: evidence.length
										? "unchanged"
										: "failed"),
							result:
								report?.summary ??
								note?.summary ??
								knowRes.result ??
								"根拠を確認できなかった",
							remaining: report?.remaining ?? knowRes.remaining ?? "",
							sources: evidence.flatMap(
								(e) =>
									e.sources ?? (e.tool === "sandbox_read" ? [e.summary] : []),
							),
							refs: [
								...(contextId ? [contextId] : []),
								...localEvidenceRefs(evidence, note?.id, research?.localRefs),
								...(note ? note.refs : []),
							],
							...(note
								? { wiki: { id: note.id, revision: note.revision } }
								: {}),
							...(reportAsk ? { reportAskId: reportAsk.id } : {}),
							...(targetInterest && !research
								? { interestId: targetInterest.id }
								: {}),
						});
						if (
							note ||
							(!research &&
								decision.initiative === "self" &&
								knowRes.madeNovelChange)
						)
							memory.afterCommit();
						if (research) {
							const ask = reportAsk;
							if (ask)
								emitWithHook({
									type: "ask_created",
									at: now(),
									id: ask.id,
									kind: ask.kind,
									topic: ask.topic,
									text: ask.text,
								});
							break;
						}
						if (knowRes.thought) finalThought = knowRes.thought;
						// Immediately turn newly written Wiki knowledge into a conversational [ask] draft when allowed.
						// Do NOT reset consecutiveKnowledge here — only main non-knowledge steps or user turns do.
						if (knowRes.finding && !signal.aborted && canDraftAsk) {
							if (knowRes.share) {
								const finding = knowRes.finding;
								const result = input.store.enqueueAsk({
									kind: "share",
									topic: finding.title,
									text: knowRes.share,
									whyForUser: finding.change,
									origin:
										input.store.readWiki(finding.id)?.origins[0] ??
										"self_thought",
									finding,
									refs: [`wiki:${finding.id}`, ...finding.refs],
									interestId: targetInterest?.id ?? null,
									at: now(),
								});
								if (result.created && result.ask) {
									const { id, kind, topic, text } = result.ask;
									emitWithHook({
										type: "ask_created",
										at: now(),
										id,
										kind,
										topic,
										text,
									});
								}
								break;
							}
							const askRes = await runAskPhase({
								store: input.store,
								luna: input.luna,
								config: input.config,
								goal: "今回の finding からユーザーに役立つ変化を1つだけ共有する。話す価値がまだ薄ければ下書きは不要。",
								finding: knowRes.finding,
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
						askAttempts++;
						const speech = decision.nextAction === "ask" && decision.speech;
						if (speech) {
							const waiting = input.store.openQuestion();
							if (waiting && speech.kind === "question") {
								rememberAction("[ask] 返答待ちのため質問を保留");
								break;
							}
							const stable =
								speechBefore === input.store.speechRevision &&
								memoryBefore === input.store.memoryRevision;
							const saved = input.store.enqueueAsk({
								...speech,
								whyForUser: decision.goal,
								origin: "self_thought",
								interestId: targetInterest?.id ?? null,
								at: now(),
							});
							const draft = saved.ask;
							if (saved.created && draft) {
								if (
									!waiting &&
									!askPressure &&
									!unansweredProactive &&
									stable &&
									simpleSpeech
								) {
									markReady(input.store, draft);
								}
								emitWithHook({
									type: "ask_created",
									at: now(),
									id: draft.id,
									kind: draft.kind,
									topic: draft.topic,
									text: draft.text,
								});
							}
							rememberAction(
								saved.created
									? "[ask] 発話案を確定"
									: "[ask] 重複または無効な発話案を見送り",
							);
							break;
						}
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
						askAttempts = 0;
						const { runDevPhase } = await import("./phases/dev.ts");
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
						if (devRes.completed) memory.afterCommit();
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
				return {
					rested,
					aborted: false,
					rounds,
					thought: finalThought,
					nextThinkInSec: decision.nextThinkInSec,
				};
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
