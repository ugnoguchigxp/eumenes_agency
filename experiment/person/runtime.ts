import { createDriveEngine, type DriveEngine } from "./drive.ts";
import { createExecutiveEngine, type ExecutiveEngine } from "./executive.ts";
import { BudgetExceededError, type LunaClient } from "./luna.ts";
import type { Sandbox } from "./sandbox.ts";
import type { PersonStore } from "./store.ts";
import type {
	DevProposal,
	DriveEvent,
	DriveStage,
	DriveStatus,
	PersonConfig,
} from "./types.ts";
import { pollFeeds, type FetchLike } from "./web.ts";

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export interface PersonRuntime {
	readonly store: PersonStore;
	readonly sandbox: Sandbox;
	readonly drive: DriveEngine;
	readonly executive: ExecutiveEngine;
	start(): void;
	stop(): Promise<void>;
	pause(): void;
	resume(): void;
	setQuiet(minutes: number): void;
	approveDevelopment(id: string, reason?: string): DevProposal | null;
	rejectDevelopment(id: string, reason?: string): DevProposal | null;
	setUserTyping(typing: boolean): void;
	submitUserMessage(text: string): Promise<string>;
	pollFeedsNow(): Promise<number>;
	status(): {
		readonly running: boolean;
		readonly paused: boolean;
		readonly quietUntil: number | null;
		readonly foregroundBusy: boolean;
		readonly unansweredProactive: number;
		readonly drive: DriveStatus;
		readonly usage: { readonly calls: number; readonly usd: number };
	};
}

export function createPersonRuntime(input: {
	readonly store: PersonStore;
	readonly sandbox: Sandbox;
	readonly luna: LunaClient;
	readonly config: PersonConfig;
	readonly emit: (event: DriveEvent) => void;
	readonly fetcher?: FetchLike;
	readonly now?: () => number;
}): PersonRuntime {
	const now = input.now ?? (() => Date.now());
	const emit = (event: DriveEvent) => {
		input.store.appendTrace({ ...event });
		input.emit(event);
	};

	let running = false;
	let paused = false;
	let quietUntil: number | null = null;
	let userTyping = false;
	let foregroundBusy = false;
	const lastAgentMsg = [...input.store.recentChat(8)]
		.reverse()
		.find((m) => m.role === "assistant" || m.role === "proactive");
	let lastProactiveAt: number | null = null;
	let lastReplyAt: number | null = lastAgentMsg?.at ?? null;
	let lastAgentTextLength = lastAgentMsg?.text.length ?? 0;
	let unansweredProactive = 0;
	let lastFeedPollAt = 0;
	let driveRunning = false;
	let speechBusy = false;
	let lastStage: DriveStage | null = null;
	let lastStepAt: number | null = null;
	let lastThought: string | null = null;
	let lastUserFocus: string | null = null;
	let lastInterestTopic: string | null = null;
	let lastError: string | null = null;
	let errorStreak = 0;

	let lifeAbort: AbortController | null = null;
	let driveAbort: AbortController | null = null;
	let wakeResolve: (() => void) | null = null;
	let wakeSpeechResolve: (() => void) | null = null;
	let loopPromise: Promise<void> | null = null;
	let speechLoopPromise: Promise<void> | null = null;
	let foregroundChain: Promise<unknown> = Promise.resolve();

	const wakeLoop = () => {
		const fn = wakeResolve;
		wakeResolve = null;
		fn?.();
	};

	const wakeSpeech = () => {
		const fn = wakeSpeechResolve;
		wakeSpeechResolve = null;
		fn?.();
	};

	const waitSpeechOrTimeout = (
		ms: number,
		signal: AbortSignal,
	): Promise<void> => {
		if (signal.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				if (wakeSpeechResolve === finish) wakeSpeechResolve = null;
				resolve();
			};
			wakeSpeechResolve = finish;
			const timer = setTimeout(finish, Math.max(0, ms));
			signal.addEventListener("abort", finish, { once: true });
		});
	};

	const waitWakeOrTimeout = (
		ms: number,
		signal: AbortSignal,
	): Promise<void> => {
		if (signal.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				if (wakeResolve === finish) wakeResolve = null;
				resolve();
			};
			wakeResolve = finish;
			const timer = setTimeout(finish, Math.max(0, ms));
			signal.addEventListener("abort", finish, { once: true });
		});
	};

	const setQuiet = (minutes: number) => {
		quietUntil = minutes <= 0 ? null : now() + minutes * 60_000;
		emit({ type: "quiet_changed", at: now(), until: quietUntil });
	};

	const dropProposalAsks = (proposalId: string, reason: string) => {
		for (const ask of input.store.draftAsks()) {
			if (ask.proposalId === proposalId) {
				input.store.setAskStatus(ask.id, "dropped", reason, now());
			}
		}
	};

	const approveDevelopment = (
		id: string,
		reason?: string,
	): DevProposal | null => {
		const proposal = input.store.getDevProposal(id);
		if (!proposal || proposal.status !== "pending") return null;
		const updated = input.store.setDevProposalStatus(id, "approved", {
			...(reason !== undefined ? { decisionReason: reason } : {}),
			at: now(),
		});
		if (!updated) return null;
		dropProposalAsks(id, "approved_by_user");
		emit({
			type: "dev_approved",
			at: now(),
			id: updated.id,
			title: updated.title,
		});
		wakeLoop();
		return updated;
	};

	const rejectDevelopment = (
		id: string,
		reason?: string,
	): DevProposal | null => {
		const proposal = input.store.getDevProposal(id);
		if (
			!proposal ||
			(proposal.status !== "pending" && proposal.status !== "approved")
		) {
			return null;
		}
		const finalReason = reason?.trim() || "rejected_by_user";
		const updated = input.store.setDevProposalStatus(id, "rejected", {
			decisionReason: finalReason,
			at: now(),
		});
		if (!updated) return null;
		dropProposalAsks(id, "rejected_by_user");
		emit({
			type: "dev_rejected",
			at: now(),
			id: updated.id,
			title: updated.title,
			reason: finalReason,
		});
		return updated;
	};

	const getDriveStatus = (): DriveStatus => ({
		running: driveRunning,
		lastStage,
		lastStepAt,
		lastThought,
		lastUserFocus,
		lastInterestTopic,
		recentActions: [...drive.recentActions],
		lastError,
	});

	const drive = createDriveEngine({
		store: input.store,
		sandbox: input.sandbox,
		luna: input.luna,
		config: input.config,
		emit: (ev) => {
			if (ev.type === "drive_start") lastInterestTopic = ev.topic;
			if (ev.type === "drive_stage") lastStage = ev.stage;
			if (ev.type === "drive_thought") {
				lastThought = ev.text;
				if (ev.userFocus) lastUserFocus = ev.userFocus;
			}
			emit(ev);
		},
		onAskCreated: wakeSpeech,
		shouldDraftAsk: () =>
			unansweredProactive === 0 && input.store.draftAsks().length < 2,
		getUnansweredProactive: () => unansweredProactive,
		...(input.fetcher ? { fetcher: input.fetcher } : {}),
		now,
	});

	const executive = createExecutiveEngine({
		store: input.store,
		sandbox: input.sandbox,
		luna: input.luna,
		config: input.config,
		emit,
		getDriveStatus,
		setQuiet,
		approveDevelopment,
		rejectDevelopment,
		...(input.fetcher ? { fetcher: input.fetcher } : {}),
		now,
	});

	const pollFeedsNow = async (): Promise<number> => {
		const feeds = input.store.listFeeds();
		if (feeds.length === 0) return 0;
		const signal = lifeAbort?.signal ?? new AbortController().signal;
		const t = now();
		lastFeedPollAt = t;
		const result = await pollFeeds(
			feeds,
			input.store.seenFeedIds(),
			signal,
			input.fetcher,
			t,
		);
		const errors: string[] = [];
		for (const st of result.statuses) {
			input.store.setFeedStatus(st.id, t, st.error);
			if (st.error) errors.push(`${st.id}: ${st.error}`);
		}
		const added = input.store.upsertFeedItems(result.newItems);
		emit({
			type: "feed_update",
			at: t,
			feedCount: result.statuses.length,
			newItems: added,
			errors,
		});
		return added;
	};

	const tryFlushOneAsk = async (signal: AbortSignal) => {
		if (speechBusy) return;
		const drafts = input.store.draftAsks();
		if (drafts.length === 0) return;
		speechBusy = true;
		try {
			const lastAgentSpokeAt = Math.max(
				lastProactiveAt ?? -Infinity,
				lastReplyAt ?? -Infinity,
			);
			const evaluation = await executive.evaluateAsks(
				drafts,
				{
					quietUntil,
					userTyping,
					foregroundBusy,
					lastProactiveAt,
					lastAgentSpokeAt: Number.isFinite(lastAgentSpokeAt)
						? lastAgentSpokeAt
						: null,
					unansweredProactive,
					lastAgentTextLength,
				},
				signal,
			);
			const t = now();
			for (const dropped of evaluation.droppedIds) {
				input.store.setAskStatus(dropped.id, "dropped", dropped.reason, t);
				emit({
					type: "ask_dropped",
					at: t,
					id: dropped.id,
					reason: dropped.reason,
				});
			}
			if (evaluation.status === "spoken") {
				if (
					signal.aborted ||
					foregroundBusy ||
					userTyping ||
					paused ||
					(quietUntil !== null && t < quietUntil)
				) {
					emit({
						type: "ask_held",
						at: t,
						id: evaluation.id,
						reason: "user_busy",
					});
					return;
				}
				const target = drafts.find((d) => d.id === evaluation.id);
				input.store.setAskStatus(evaluation.id, "spoken", evaluation.reason, t);
				input.store.appendChat({
					role: "proactive",
					text: evaluation.utterance,
					at: t,
					refs: target?.refs ?? [],
				});
				lastProactiveAt = t;
				lastReplyAt = t;
				lastAgentTextLength = evaluation.utterance.length;
				unansweredProactive++;
				emit({
					type: "ask_spoken",
					at: t,
					id: evaluation.id,
					kind: target?.kind ?? "share",
					utterance: evaluation.utterance,
					reason: evaluation.reason,
				});
			} else if (evaluation.status === "held") {
				if (!evaluation.codeGate && evaluation.id) {
					input.store.incrementAskHold(evaluation.id, evaluation.reason, t);
				}
				if (!evaluation.codeGate) {
					emit({
						type: "ask_held",
						at: t,
						id: evaluation.id ?? drafts[0]!.id,
						reason: evaluation.reason,
					});
				}
			}
		} finally {
			speechBusy = false;
		}
	};

	const runSpeechLoop = async (signal: AbortSignal) => {
		while (!signal.aborted) {
			if (!paused && !foregroundBusy && !userTyping) {
				try {
					await tryFlushOneAsk(signal);
				} catch (error) {
					if (error instanceof BudgetExceededError) {
						paused = true;
						lastError = error.message;
						emit({
							type: "budget_stop",
							at: now(),
							spentUsd: error.spentUsd,
							limitUsd: error.limitUsd,
						});
					}
				}
			}
			await waitSpeechOrTimeout(2_000, signal);
		}
	};

	const runLoop = async (signal: AbortSignal) => {
		while (!signal.aborted) {
			if (paused || foregroundBusy) {
				await waitWakeOrTimeout(250, signal);
				continue;
			}

			if (now() - lastFeedPollAt >= input.config.feedIntervalMs) {
				try {
					await pollFeedsNow();
				} catch {
					// Feed polling never kills the Drive loop.
				}
			}

			if (signal.aborted || paused || foregroundBusy) continue;

			const ac = new AbortController();
			driveAbort = ac;
			const onLifeAbort = () => ac.abort();
			signal.addEventListener("abort", onLifeAbort, { once: true });

			driveRunning = true;
			let rested = false;
			try {
				const res = await drive.step(ac.signal);
				rested = res.rested;
				lastStepAt = now();
				lastError = null;
				errorStreak = 0;
			} catch (error) {
				if (error instanceof BudgetExceededError) {
					paused = true;
					lastError = error.message;
					emit({
						type: "budget_stop",
						at: now(),
						spentUsd: error.spentUsd,
						limitUsd: error.limitUsd,
					});
					continue;
				}
				if (!ac.signal.aborted && !signal.aborted) {
					errorStreak++;
					const message =
						error instanceof Error ? error.message : String(error);
					lastError = message;
					const backoffMs =
						errorStreak === 1 ? 5_000 : errorStreak === 2 ? 15_000 : 30_000;
					emit({ type: "drive_error", at: now(), message, backoffMs });
					await waitWakeOrTimeout(backoffMs, signal);
				}
			} finally {
				driveRunning = false;
				if (driveAbort === ac) driveAbort = null;
				signal.removeEventListener("abort", onLifeAbort);
			}

			if (signal.aborted || paused || foregroundBusy) continue;
			let nextWaitMs = input.config.stepDelayMs;
			if (input.config.stepDelayMs > 0) {
				if (rested) {
					nextWaitMs = Math.min(
						60_000,
						Math.max(input.config.stepDelayMs * 3, 20_000),
					);
				} else if (unansweredProactive >= 1) {
					nextWaitMs = Math.min(60_000, input.config.stepDelayMs * 2);
				}
			}
			await waitWakeOrTimeout(nextWaitMs, signal);
		}
	};

	const submitUserMessage = (text: string): Promise<string> => {
		const runTurn = async (): Promise<string> => {
			foregroundBusy = true;
			driveAbort?.abort();
			wakeLoop();
			// Give the aborted Drive step a brief yield to release cleanly.
			await sleepAbortable(0, new AbortController().signal);
			const turnAbort = new AbortController();
			try {
				const res = await executive.handleUserTurn(text, turnAbort.signal);
				lastReplyAt = now();
				lastAgentTextLength = res.reply.length;
				unansweredProactive = 0;
				if (!res.quietChanged && quietUntil !== null && now() < quietUntil) {
					setQuiet(0);
				}
				return res.reply;
			} finally {
				foregroundBusy = false;
				wakeLoop();
				wakeSpeech();
			}
		};
		const next = foregroundChain.then(runTurn, runTurn);
		foregroundChain = next.catch(() => undefined);
		return next;
	};

	return {
		store: input.store,
		sandbox: input.sandbox,
		drive,
		executive,

		start() {
			if (running) return;
			running = true;
			lifeAbort = new AbortController();
			loopPromise = runLoop(lifeAbort.signal);
			speechLoopPromise = runSpeechLoop(lifeAbort.signal);
		},

		async stop() {
			if (!running) return;
			running = false;
			lifeAbort?.abort();
			driveAbort?.abort();
			wakeLoop();
			wakeSpeech();
			await Promise.all([
				loopPromise?.catch(() => undefined),
				speechLoopPromise?.catch(() => undefined),
			]);
			await foregroundChain.catch(() => undefined);
			loopPromise = null;
			speechLoopPromise = null;
			lifeAbort = null;
			driveAbort = null;
		},

		pause() {
			paused = true;
			driveAbort?.abort();
			wakeLoop();
			wakeSpeech();
			emit({ type: "paused_changed", at: now(), paused: true });
		},

		resume() {
			paused = false;
			wakeLoop();
			wakeSpeech();
			emit({ type: "paused_changed", at: now(), paused: false });
		},

		setQuiet,
		approveDevelopment,
		rejectDevelopment,

		setUserTyping(typing) {
			userTyping = typing;
		},

		submitUserMessage,
		pollFeedsNow,

		status() {
			return {
				running,
				paused,
				quietUntil,
				foregroundBusy,
				unansweredProactive,
				drive: getDriveStatus(),
				usage: input.store.usageSummary(),
			};
		},
	};
}
