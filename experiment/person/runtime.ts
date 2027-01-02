import type { NoteWriter } from "../../runtime/agenda/web-research.ts";
import type { ProgressSink } from "./stream.ts";
import { scopeOf } from "./approval.ts";
import { isFindingShare, readingIntervalMs, turnAllows } from "./turn.ts";
import { deliver, currentFinding } from "./delivery.ts";
import { createDriveEngine, type DriveEngine } from "./drive.ts";
import { createDelegatedResearch } from "./delegated-research.ts";
import { createExecutiveEngine, type ExecutiveEngine } from "./executive.ts";
import { BudgetExceededError, type LunaClient } from "./luna.ts";
import type { Sandbox } from "./sandbox.ts";
import type { PersonStore } from "./store.ts";
import type {
	DevProposal,
	DriveEvent,
	DriveStage,
	DriveTrigger,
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

function delayMs(seconds: number | undefined) {
	return seconds !== undefined &&
		Number.isInteger(seconds) &&
		seconds >= 1 &&
		seconds <= 86400
		? seconds * 1000
		: 8000;
}

// A deadline that passed during this step was not visible to its Think.
// A previously due, unselected task must not create a zero-delay loop.
export function scheduleThink(
	now: number,
	started: number,
	seconds: number | undefined,
	fixedMs: number | null,
	tasks: readonly Research[],
	waitForInput = false,
) {
	const scheduled = tasks.filter(
		(task) => task.userTurnId && !task.web && !task.files?.length,
	);
	const wait =
		waitForInput &&
		fixedMs === null &&
		!scheduled.some((task) => (task.waitUntil ?? 0) <= now);
	const delay = fixedMs ?? delayMs(seconds);
	let nextThinkAt: number | null = wait ? null : now + delay;
	let source: "input" | "research" | "think" | "fixed" = wait
		? "input"
		: fixedMs === null
			? "think"
			: "fixed";
	for (const task of scheduled) {
		if (
			task.waitUntil !== undefined &&
			task.waitUntil > started &&
			(nextThinkAt === null || task.waitUntil < nextThinkAt)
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
	seedInterest(topic: string): ReturnType<PersonStore["seedInterest"]>;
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
		readonly usage: ReturnType<PersonStore["usageSummary"]>;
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
	readonly webResearch?: NoteWriter;
	readonly now?: () => number;
}): PersonRuntime {
	const now = input.now ?? (() => Date.now());
	const emit = (event: DriveEvent) => {
		input.store.appendTrace({ ...event });
		input.emit(event);
	};

	let running = false;
	let paused = false;
	const quiet = { ...input.store.conversation().quiet };
	const effectiveQuiet = () =>
		Math.max(0, ...Object.values(quiet).filter((v) => v > now())) || null;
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
		if (m.role === "proactive" && !m.report) unansweredProactive++;
	}
	let lastFeedPollAt = 0;
	let driveRunning = false;
	let speechBusy = false;
	let announcedFindingWait: string | undefined;
	let lastStage: DriveStage | null = null;
	let lastStepAt: number | null = null;
	let nextThinkAt: number | null = null;
	// An earlier conversational wake must not replace the time Person chose
	// for its own work. Keep one deadline of each kind and use one timer.
	let appointment: number | undefined;
	let personalAt: number | undefined;
	let waitingForInput = false;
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

	let trigger: DriveTrigger = "start";
	const wakeLoop = (reason: DriveTrigger) => {
		if (reason === "resume" || reason === "withdrawal") {
			personalAt = undefined;
			appointment = undefined;
		} else if (reason === "input") appointment = undefined;
		trigger = reason;
		nextThinkAt = null;
		waitingForInput = false;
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
	let directReplyUser: string | undefined;
	const onDriveEvent = (ev: DriveEvent) => {
		if (ev.type === "drive_start") {
			lastInterestTopic = ev.topic;
			ev = { ...ev, trigger };
		}
		if (ev.type === "ask_created") {
			// Lower bound only. Delivery still checks live input, agreements,
			// unanswered questions and evidence at the time of sending.
			const earliestAt = Math.max(
				ev.at,
				ev.notBefore ?? 0,
				(lastReplyAt ?? -Infinity) +
					readingIntervalMs(input.config.speakIntervalSec, lastAgentTextLength),
			);
			ev = { ...ev, earliestAt };
		}
		if (ev.type === "drive_stage") lastStage = ev.stage;
		if (ev.type === "drive_thought") {
			lastThought = ev.text;
			if (ev.userFocus) lastUserFocus = ev.userFocus;
		}
		emit(ev);
	};
	const shouldDraftAsk = () => {
		if (
			effectiveQuiet() !== null ||
			unansweredProactive >= input.config.maxUnanswered
		)
			return false;
		const waiting = input.store.openQuestion() !== null;
		return (
			input.store
				.draftAsks()
				.filter((a) => !a.report && (!waiting || a.kind === "share")).length < 2
		);
	};
	const delegatedResearch =
		input.webResearch &&
		createDelegatedResearch({
			store: input.store,
			writer: input.webResearch,
			canStart: () => running && !paused,
			now,
			canShare: () => !paused && !foregroundBusy && shouldDraftAsk(),
			onReady: (draft, checked) => {
				// The current Think already chose this check. Its own sources
				// should not immediately schedule another pass over the same note.
				if (checked) drive.markReviewed(checked);
				if (draft)
					onDriveEvent({
						type: "ask_created",
						at: draft.createdAt,
						id: draft.id,
						kind: draft.kind,
						topic: draft.topic,
						text: draft.text,
						...(draft.notBefore !== undefined
							? { notBefore: draft.notBefore }
							: {}),
					});
				if (drive.hasNewMaterial()) wakeLoop("research");
				wakeSpeech();
			},
			onError: (error) => {
				lastError =
					"Codex の調査結果を保存できませんでした " +
					(error instanceof Error ? error.name : "Error");
				emit({
					type: "drive_error",
					at: now(),
					message: lastError,
					backoffMs: 0,
				});
			},
		});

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

	const saveQuiet = (
		reason: "manual" | "timed" | "away" | "returned" | "expired",
	) => {
		speechEpoch++;
		if (
			effectiveQuiet() === null &&
			Object.keys(input.store.conversation().quiet ?? {}).length
		)
			input.store.expireDrafts("quiet_ended");
		input.store.setConversation({
			...input.store.conversation(),
			quiet: { ...quiet },
		});
		emit({ type: "quiet_changed", at: now(), until: effectiveQuiet(), reason });
		wakeSpeech();
	};
	const setQuiet = (minutes: number, away?: boolean) => {
		const reason = away === undefined ? "manual" : away ? "away" : "timed";
		if (minutes <= 0) {
			if (reason === "manual") {
				delete quiet.manual;
				delete quiet.away;
				delete quiet.timed;
			} else delete quiet[reason];
		} else {
			quiet[reason] = now() + minutes * 60000;
			input.store.expireDrafts("quiet");
		}
		saveQuiet(reason);
	};
	const expireQuiet = () => {
		const expired = (["manual", "away", "timed"] as const).filter(
			(k) => quiet[k] !== undefined && quiet[k] <= now(),
		);
		if (expired.length) {
			for (const k of expired) delete quiet[k];
			saveQuiet("expired");
		}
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
		wakeLoop("approval");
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
		emit: onDriveEvent,
		...(delegatedResearch
			? {
					verification: {
						userId: () => directReplyUser,
						start: delegatedResearch.verify,
					},
				}
			: {}),
		onAskCreated: wakeSpeech,
		shouldDraftAsk,
		getUnansweredProactive: () => unansweredProactive,
		...(input.fetcher ? { fetcher: input.fetcher } : {}),
		now,
	});

	input.store.onWithdrawal(() => {
		speechEpoch++;
		driveAbort?.abort();
		drive.memory.cancel();
		input.sandbox.invalidate();
		delegatedResearch?.sync();
		lastUserFocus = lastThought = lastInterestTopic = lastError = null;
		wakeLoop("withdrawal");
		wakeSpeech();
	});
	const executive = createExecutiveEngine({
		store: input.store,
		sandbox: input.sandbox,
		luna: input.luna,
		config: input.config,
		emit,
		...(input.onProgress ? { onProgress: input.onProgress } : {}),
		...(delegatedResearch
			? {
					onResearchChanged: delegatedResearch.sync,
					onDirectReply: (userId: string) => {
						directReplyUser = userId;
					},
				}
			: {}),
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
		if (added && drive.hasNewMaterial()) wakeLoop("material");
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
		const before = input.store.research();
		const drafts = input.store.draftAsks();
		// A changed file may have returned a promised report to the work queue.
		if (input.store.research() !== before) {
			delegatedResearch?.sync();
			wakeLoop("research");
		}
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
					quietUntil: effectiveQuiet(),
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
				effectiveQuiet() !== null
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
				if (
					!target ||
					speechEpoch !== epoch ||
					!turnAllows(input.store.conversation(), target, t) ||
					!input.store.draftAsks().some((a) => a.id === target.id) ||
					!currentFinding(input.store, target)
				)
					return;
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
				if (!target.report) unansweredProactive++;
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

	const retryDelay = (failures: number) =>
		failures === 1 ? 5_000 : failures === 2 ? 15_000 : 30_000;
	const runSpeechLoop = async (signal: AbortSignal) => {
		let failures = 0;
		while (!signal.aborted) {
			let delay = 2_000;
			try {
				expireQuiet();
				if (!paused && !foregroundBusy && !userTyping) {
					await tryFlushOneAsk(signal);
					failures = 0;
				}
			} catch (error) {
				if (signal.aborted) return;
				if (error instanceof BudgetExceededError) {
					paused = true;
					lastError = error.message;
					emit({
						type: "budget_stop",
						at: now(),
						spentUsd: error.spentUsd,
						limitUsd: error.limitUsd,
					});
				} else {
					// Retain the draft on transient failures. An unchanged prompt
					// must not be resubmitted on every two-second polling tick.
					delay = retryDelay(++failures);
					lastError =
						"発話判定を保留 " + (error instanceof Error ? error.name : "Error");
					emit({
						type: "drive_error",
						at: now(),
						message: lastError,
						backoffMs: delay,
					});
				}
			}
			await waitSpeechOrTimeout(delay, signal);
		}
	};

	// Only explicit file waits need polling. Never scan the workspace or wake
	// Think while a writer is still changing one of the requested files.
	const observations = new Map<string, { version: string; since: number }>();
	const checkArrivals = () => {
		const tasks = input.store.research();
		const waiting = tasks.filter((r) => r.files?.length);
		if (!waiting.length) {
			observations.clear();
			return Infinity;
		}
		const ready = new Set<string>();
		for (const task of waiting) {
			let version = "";
			try {
				const versions = task.files!.map((file) => input.sandbox.version(file));
				if (versions.every(Boolean)) version = versions.join(",");
			} catch {
				/* Not a safe regular file yet. */
			}
			if (!version) {
				observations.delete(task.id);
				continue;
			}
			const seen = observations.get(task.id);
			if (seen?.version !== version)
				observations.set(task.id, { version, since: now() });
			else if (now() - seen.since >= 500) ready.add(task.id);
		}
		if (ready.size) {
			input.store.saveResearch(
				tasks.map((task) => {
					if (!ready.has(task.id)) return task;
					observations.delete(task.id);
					const { files, ...rest } = task;
					return {
						...rest,
						next: "届いた資料を確認 " + files!.join(", "),
						waitUntil: 0,
					};
				}),
			);
			wakeLoop("material");
		}
		return 1000;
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

			let nextFileCheck: number;
			try {
				nextFileCheck = checkArrivals();
			} catch (error) {
				const backoffMs = retryDelay(++errorStreak);
				lastError =
					"資料の到着確認を保留 " +
					(error instanceof Error ? error.name : "Error");
				emit({ type: "drive_error", at: now(), message: lastError, backoffMs });
				await waitWakeOrTimeout(backoffMs, signal);
				continue;
			}
			// Polling by itself does not call Think. New material or a request can wake it.
			if (waitingForInput && drive.hasNewMaterial()) wakeLoop("material");
			if (waitingForInput || (nextThinkAt !== null && nextThinkAt > now())) {
				const feedIn = lastFeedPollAt + input.config.feedIntervalMs - now();
				await waitWakeOrTimeout(
					Math.min(
						(nextThinkAt ?? Infinity) - now(),
						feedIn > 0 ? feedIn : Infinity,
						nextFileCheck,
					),
					signal,
				);
				continue;
			}
			nextThinkAt = null;
			const generation = wakeGeneration;
			const startedAt = now();
			if (appointment !== undefined && appointment <= startedAt)
				appointment = undefined;
			const personalDue = personalAt !== undefined && personalAt <= startedAt;
			const ac = new AbortController();
			driveAbort = ac;
			const onLifeAbort = () => ac.abort();
			signal.addEventListener("abort", onLifeAbort, { once: true });

			driveRunning = true;
			try {
				const res = await drive.step(ac.signal, personalDue);
				delegatedResearch?.sync();
				if (signal.aborted || ac.signal.aborted || res.aborted) continue;
				// An interrupted decision never consumed the personal wake.
				if (personalDue) personalAt = undefined;
				lastStepAt = now();
				let planned = scheduleThink(
					lastStepAt,
					startedAt,
					res.nextThinkInSec,
					input.config.stepDelayMs,
					input.store.research(),
					res.waitForInput,
				);
				if (input.config.stepDelayMs === null && !res.waitForInput) {
					const at = lastStepAt + delayMs(res.nextThinkInSec);
					if (res.independent)
						personalAt = Math.min(personalAt ?? Infinity, at);
					else appointment = Math.min(appointment ?? Infinity, at);
				}
				// An event that arrived during this step still gets its own turn.
				if (generation !== wakeGeneration) continue;
				const earlier = Math.min(
					appointment ?? Infinity,
					personalAt ?? Infinity,
				);
				if (earlier < (planned.nextThinkAt ?? Infinity))
					planned = {
						source: "think",
						nextThinkAt: Math.max(lastStepAt, earlier),
					};
				trigger = planned.source;
				nextThinkAt = planned.nextThinkAt;
				waitingForInput = planned.source === "input";
				emit({
					type: "drive_scheduled",
					at: lastStepAt,
					...planned,
					...(personalAt !== undefined ? { personalAt } : {}),
				});
				if (planned.nextThinkAt !== null && planned.nextThinkAt <= lastStepAt)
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
					trigger = "retry";
					const message =
						error instanceof Error ? error.message : String(error);
					lastError = message;
					const backoffMs = retryDelay(errorStreak);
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
			wakeLoop("input");
			// Give the aborted Drive step a brief yield to release cleanly.
			await sleepAbortable(0, new AbortController().signal);
			const signal = lifeAbort?.signal ?? new AbortController().signal;
			try {
				signal.throwIfAborted();
				const res = await executive.handleUserTurn(text, signal);
				lastReplyAt = now();
				lastAgentTextLength = res.reply.length;
				unansweredProactive = 0;
				if (quiet.away !== undefined && !res.quietChanged) {
					delete quiet.away;
					saveQuiet("returned");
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
				delegatedResearch?.sync();
				wakeLoop("input");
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
			trigger = "start";
			lifeAbort = new AbortController();
			delegatedResearch?.sync();
			loopPromise = runLoop(lifeAbort.signal);
			speechLoopPromise = runSpeechLoop(lifeAbort.signal);
		},

		async stop() {
			drive.memory.cancel();
			if (!running) return;
			running = false;
			lifeAbort?.abort();
			driveAbort?.abort();
			delegatedResearch?.stop();
			wakeLoop("resume");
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
			wakeLoop("resume");
			wakeSpeech();
			emit({ type: "paused_changed", at: now(), paused: true });
		},

		resume() {
			paused = false;
			delegatedResearch?.sync();
			wakeLoop("resume");
			wakeSpeech();
			emit({ type: "paused_changed", at: now(), paused: false });
		},

		setQuiet,
		approveDevelopment,
		rejectDevelopment,
		seedInterest(topic) {
			const result = input.store.seedInterest(
				topic,
				"ユーザーが /seed で追加",
				now(),
			);
			wakeLoop("seed");
			return result;
		},

		setUserTyping(typing) {
			if (userTyping === typing) return;
			speechEpoch++;
			userTyping = typing;
			if (!typing) {
				// Enter clears the typing flag and submits in the same tick.
				// Only resume the old draft when no message followed.
				const epoch = speechEpoch;
				queueMicrotask(() => {
					if (epoch === speechEpoch) wakeSpeech();
				});
			}
		},

		submitUserMessage,
		pollFeedsNow,

		status() {
			return {
				running,
				paused,
				quietUntil: effectiveQuiet(),
				foregroundBusy,
				unansweredProactive,
				drive: getDriveStatus(),
				usage: input.store.usageSummary(),
			};
		},
	};
}
