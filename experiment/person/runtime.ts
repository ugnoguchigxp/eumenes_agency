import type { ProgressSink } from "./stream.ts";
import { scopeOf } from "./approval.ts";
import { isFindingShare } from "./turn.ts";
import { deliver } from "./delivery.ts";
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
	Research,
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

// A deadline that passed during this step was not visible to its Think.
// A previously due, unselected task must not create a zero-delay loop.
export function scheduleThink(
	now: number,
	started: number,
	seconds: number | undefined,
	fixedMs: number | null,
	tasks: readonly Research[],
) {
	const delay =
		fixedMs ??
		(seconds !== undefined &&
		Number.isInteger(seconds) &&
		seconds >= 1 &&
		seconds <= 86400
			? seconds * 1000
			: 8000);
	let nextThinkAt = now + delay;
	let source: "research" | "think" | "fixed" =
		fixedMs === null ? "think" : "fixed";
	for (const task of tasks) {
		if (
			task.userTurnId &&
			task.waitUntil !== undefined &&
			task.waitUntil > started &&
			task.waitUntil < nextThinkAt
		) {
			nextThinkAt = Math.max(now, task.waitUntil);
			source = "research";
		}
	}
	return { nextThinkAt, source };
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
	readonly onProgress?: ProgressSink;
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
	let untilReturn = false;
	let speechEpoch = 0;
	let userTyping = false;
	let foregroundBusy = false;
	const history = input.store.recentChat(
		Math.max(8, input.config.maxUnanswered + 1),
	);
	const lastAgentMsg = [...history]
		.reverse()
		.find((m) => m.role === "assistant" || m.role === "proactive");
	let lastProactiveAt: number | null =
		[...history].reverse().find((m) => m.role === "proactive")?.at ?? null;
	let lastReplyAt: number | null = lastAgentMsg?.at ?? null;
	let lastAgentTextLength = lastAgentMsg?.text.length ?? 0;
	let unansweredProactive = 0;
	for (const m of history) {
		if (m.role === "user") unansweredProactive = 0;
		if (m.role === "proactive") unansweredProactive++;
	}
	let lastFeedPollAt = 0;
	let driveRunning = false;
	let speechBusy = false;
	let announcedFindingWait: string | undefined;
	let lastStage: DriveStage | null = null;
	let lastStepAt: number | null = null;
	let nextThinkAt: number | null = null;
	let wakeGeneration = 0;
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
		nextThinkAt = null;
		wakeGeneration++;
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

	const setQuiet = (minutes: number, away = false) => {
		speechEpoch++;
		untilReturn = away && minutes > 0;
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
		sourceId?: string,
	): DevProposal | null => {
		const proposal = input.store.getDevProposal(id);
		if (
			!proposal ||
			proposal.status === "rejected" ||
			proposal.status === "completed" ||
			(proposal.status === "approved" &&
				proposal.approval &&
				proposal.approval.expiresAt > now())
		)
			return null;
		if (
			sourceId &&
			(input.store.latestUserId() !== sourceId ||
				input.store.openQuestion()?.proposalId !== id)
		)
			return null;
		const updated = input.store.setDevProposalStatus(id, "approved", {
			approval: {
				source: sourceId ? "message" : "command",
				sourceId: sourceId ?? crypto.randomUUID(),
				proposalId: id,
				workspace: input.sandbox.dir,
				scope: scopeOf(proposal),
				expiresAt: now() + 24 * 60 * 60_000,
			},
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
		nextThinkAt,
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
		shouldDraftAsk: () => {
			if (unansweredProactive >= input.config.maxUnanswered) return false;
			const waiting = input.store.openQuestion() !== null;
			return (
				input.store
					.draftAsks()
					.filter((a) => !a.report && (!waiting || a.kind === "share")).length <
				2
			);
		},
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
		...(input.onProgress ? { onProgress: input.onProgress } : {}),
		getDriveStatus,
		setQuiet,
		approveDevelopment,
		rejectDevelopment,
		...(input.fetcher ? { fetcher: input.fetcher } : {}),
		now,
	});

	const pollFeedsNow = async (): Promise<number> => {
		const feeds = input.store.listFeeds();
		if (feeds.length === 0) {
			lastFeedPollAt = now();
			return 0;
		}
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
		if (
			drafts.length === 0 ||
			(drafts.every((d) => d.kind !== "share") && input.store.openQuestion())
		)
			return;
		const epoch = speechEpoch,
			revision = input.store.speechRevision;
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
			// Applies equally to dropIds, hold counts and speech. A foreground
			// turn can finish entirely while the gate request is in flight.
			if (
				signal.aborted ||
				epoch !== speechEpoch ||
				revision !== input.store.speechRevision ||
				foregroundBusy ||
				userTyping ||
				paused ||
				(quietUntil !== null && t < quietUntil)
			)
				return;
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
				const target = drafts.find((d) => d.id === evaluation.id);
				if (!target || speechEpoch !== epoch) return;
				deliver(
					input.store,
					target,
					{
						role: "proactive",
						text: evaluation.utterance,
						at: t,
						refs: target.refs,
						purpose: evaluation.purpose,
					},
					() =>
						emit({
							type: "ask_spoken",
							at: t,
							id: target.id,
							kind: target.kind,
							utterance: evaluation.utterance,
							reason: evaluation.reason,
						}),
				);
				lastProactiveAt = t;
				lastReplyAt = t;
				lastAgentTextLength = evaluation.utterance.length;
				unansweredProactive++;
			} else if (evaluation.status === "held") {
				if (
					evaluation.codeGate &&
					(evaluation.reason === "cooldown" ||
						evaluation.reason === "max_unanswered")
				) {
					const note = drafts.find(isFindingShare);
					if (note && announcedFindingWait !== note.id) {
						announcedFindingWait = note.id;
						emit({
							type: "ask_held",
							at: t,
							id: note.id,
							reason:
								evaluation.reason === "max_unanswered"
									? "調査メモは返答待ちです"
									: "調査メモは発話間隔を空けてから共有を判断します",
						});
					}
				}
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

			// Feed checks do not spend a Think call or shorten a planned rest.
			if (nextThinkAt !== null && nextThinkAt > now()) {
				const feedIn = lastFeedPollAt + input.config.feedIntervalMs - now();
				await waitWakeOrTimeout(
					Math.min(nextThinkAt - now(), feedIn > 0 ? feedIn : Infinity),
					signal,
				);
				continue;
			}
			nextThinkAt = null;
			const generation = wakeGeneration;
			const startedAt = now();
			const ac = new AbortController();
			driveAbort = ac;
			const onLifeAbort = () => ac.abort();
			signal.addEventListener("abort", onLifeAbort, { once: true });

			driveRunning = true;
			try {
				const res = await drive.step(ac.signal);
				if (
					signal.aborted ||
					ac.signal.aborted ||
					res.aborted ||
					generation !== wakeGeneration
				)
					continue;
				lastStepAt = now();
				const planned = scheduleThink(
					lastStepAt,
					startedAt,
					res.nextThinkInSec,
					input.config.stepDelayMs,
					input.store.research(),
				);
				nextThinkAt = planned.nextThinkAt;
				emit({ type: "drive_scheduled", at: lastStepAt, ...planned });
				if (planned.nextThinkAt <= lastStepAt)
					await waitWakeOrTimeout(0, signal);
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
		}
	};

	const submitUserMessage = (text: string): Promise<string> => {
		speechEpoch++;
		const runTurn = async (): Promise<string> => {
			foregroundBusy = true;
			const resumeMemory = drive.memory.cancel();
			driveAbort?.abort();
			wakeLoop();
			// Give the aborted Drive step a brief yield to release cleanly.
			await sleepAbortable(0, new AbortController().signal);
			const signal = lifeAbort?.signal ?? new AbortController().signal;
			try {
				signal.throwIfAborted();
				const res = await executive.handleUserTurn(text, signal);
				lastReplyAt = now();
				lastAgentTextLength = res.reply.length;
				unansweredProactive = 0;
				if (
					untilReturn &&
					!res.quietChanged &&
					quietUntil !== null &&
					now() < quietUntil
				) {
					setQuiet(0);
				}
				if (
					!paused &&
					(resumeMemory ||
						text.trim().length >= 4 ||
						input.store.recentChat(1)[0]?.resolution?.status === "answered")
				)
					drive.memory.afterCommit();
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
			drive.memory.cancel();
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
			drive.memory.cancel();
			loopPromise = null;
			speechLoopPromise = null;
			lifeAbort = null;
			driveAbort = null;
		},

		pause() {
			speechEpoch++;
			paused = true;
			drive.memory.cancel();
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
			if (userTyping !== typing) speechEpoch++;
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
