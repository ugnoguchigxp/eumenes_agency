/**
 * Contracts of the agenda agent (spec/always-on-agenda-design-2026-11-08.md): code keeps the list
 * of things to do and decides when and which; the model reads words and writes content.
 */
import { reportRefSchema, type ReportRef } from "../contracts/ports.ts";
export type { ReportRef } from "../contracts/ports.ts";
import { z } from "zod";
import { emotionEmojis, type EmotionEmoji } from "../contracts/emotion.ts";

/** agenda-2: the host loop and the reply ship in the package; steer is the host's (2026-11-11). */
export const AGENDA_VERSION = "agenda-2";

/**
 * The one user setting: the shortest gap between the agent's own utterances (10 s, 1 min, 5 min).
 * It talks about once in ten seconds by default (user, 2026-11-09).
 */
export const speechIntervals = [10, 60, 300] as const;
export type SpeechIntervalSec = (typeof speechIntervals)[number];
export const defaultSpeechIntervalSec: SpeechIntervalSec = 10;
/** Words this long after the user's previous ones start a conversation anew: a reply may end in
 * any question, not only one tied to the talk. */
export const FRESH_TALK_MS = 180_000;
export const TOPIC_RECENT_MS = 300_000;
/** With nothing new for this long, the passing of time itself is new information. */
export const IDLE_PLAN_MS = 3_600_000;
/** The next line is written this long before the agent may speak, and said when it may. */
export const WRITE_AHEAD_MS = 15_000;
/** The user's words this soon after the agent's question or offer are taken as the answer to it. */
export const ANSWER_WINDOW_MS = 600_000;
/**
 * After the agent spoke (its own line or the reply), the user gets this long to respond before it
 * speaks on its own again; a topic that does not tie into the talk waits TOPIC_CHANGE_MS. At ten
 * seconds two or three lines came over one before the user could answer (user, 2026-11-11:
 * "発話したら、15秒は相手のレスポンスを待って、別のトピックを振るなら1分ぐらい空けないと違和感になります").
 */
export const RESPONSE_WAIT_MS = 15_000;
export const TOPIC_CHANGE_MS = 60_000;
/**
 * After the agent asked or offered something (its own line or the reply), the user gets this long
 * to answer before it speaks on its own again. Fifteen seconds is time to react, not to answer:
 * in the CLI the user answered in 30-40 s, and 7 of 11 own lines came over a question still open
 * (user, 2026-11-11: "若干まだ喋りすぎかな").
 */
export const ANSWER_WAIT_MS = 60_000;
/**
 * After a failure (a model call failed, the host refused a research or did not deliver a line)
 * the same is tried again after this: enough not to hammer a failing service, no more (it was a
 * minute; user, 2026-11-11: no wait without a reason).
 */
export const RESEARCH_RETRY_MS = 10_000;
/**
 * A research the host never returns stops counting as running after this, and the next one may
 * start. In the CLI research came back in 14 s (median of 44, the longest 31 s, 2026-11-10); it
 * was six hours, so one lost research stopped all research for six hours.
 */
export const RESEARCH_TTL_MS = 10 * 60_000;
/**
 * The same for a research the user asked for: the researcher decides how deep it goes (up to 15 minutes when the user
 * asked for a thorough look, 2026-11-28), so a requested one counts as running for longer.
 */
export const REQUESTED_RESEARCH_TTL_MS = 20 * 60_000;
/** How long a research counts as running: a requested one longer (`REQUESTED_RESEARCH_TTL_MS`). */
export function researchTtlMs(ticket: object): number {
	return "requested" in ticket && ticket.requested === true
		? REQUESTED_RESEARCH_TTL_MS
		: RESEARCH_TTL_MS;
}
/** When the user asks for quiet in so many words («黙って») but names no length. */
export const DEFAULT_QUIET_MIN = 60;
/**
 * Soft words («ちょっと待って», «今はそっとしておいて», «話しかけが続いてる») ask for a short
 * pause, not a long silence (the user's decision 2026-11-10: a 一時停滞).
 */
export const SOFT_QUIET_MIN = 10;

/**
 * How the user asked for quiet, as the reply reads their words: softly with no length, in so many
 * words with no length, with a length or an end time, or closing the conversation to leave.
 */
export const quietKinds = ["soft", "asked", "said", "leaving"] as const;
export type QuietKind = (typeof quietKinds)[number];

/**
 * The quiet's length from how it was asked: the code decides it when no length was said, so the
 * model never turns soft words into hours. 0 ends the quiet, whatever the kind.
 */
export function quietMinutes(kind: QuietKind, minutes: number | null): number {
	if (minutes === 0) return 0;
	if (kind === "soft") return SOFT_QUIET_MIN;
	if (kind === "asked" || minutes === null) return DEFAULT_QUIET_MIN;
	return Math.min(minutes, 1440);
}
/** Recent words kept in the working memory (never saved). */
export const SAID_KEPT = 60;

/** Open items per kind: the state stays small; a plan beyond it adds nothing. */
export const OPEN_LIMITS = { ask: 4, research: 6, talk: 4 } as const;
/** Items one plan may add per kind. */
export const PLAN_ADD_LIMITS = { ask: 2, research: 3, talk: 2 } as const;

export const agendaKinds = ["ask", "research", "talk"] as const;
/** What one welcome back gathers at most (the newest). */
export const RETURN_LINES = 3;
export const returnSummarySchema = z.strictObject({
	minutes: z.number().int().min(0),
	lines: z.array(z.string()).max(RETURN_LINES),
});
export type AgendaKind = (typeof agendaKinds)[number];

/** One thing to do. `refs` say what it rests on; forgetting any of them drops it. */
export interface AgendaItem {
	readonly report?: ReportRef;
	readonly id: string;
	readonly kind: AgendaKind;
	readonly text: string;
	readonly refs: readonly string[];
	readonly value: number;
	readonly reason: string;
	/** The user asked for it. */
	readonly requested: boolean;
	/**
	 * The agent's own reply said it would do this (research started from the reply, asked for
	 * or not): it is not dropped as a duplicate, and its result is reported when ready.
	 */
	readonly promised: boolean;
	/** `talk`: the note it is about. */
	readonly noteId: string | null;
	/**
	 * open: waiting (a research the reply asked for is queued here until the next step issues it);
	 * doing: a research handed to the researcher, an utterance handed to the host;
	 * done: finished; dropped: given up on purpose (covered, repeated, declined, forgotten);
	 * failed: `research` only, the researcher failed or never came back.
	 */
	status: "open" | "doing" | "done" | "dropped" | "failed";
	readonly createdAt: number;
	deferUntil: number | null;
	declines: number;
	endedAt: number | null;
	/** `research`: checked against the notes before it starts (null: not yet). */
	checkedRequest?: string | null;
	/** Work handed to a toolchain found through find_toolchain (the user said yes): its name. */
	delegatedTo?: string;
	/** `delegatedTo`: the assignee's open question to the user (null: none). */
	question?: string | null;
	/** `delegatedTo`: the assignee's latest one-line progress (null: none). */
	progress?: string | null;
	progressNotice?: string;
	progressFor?: string;
	developmentReview?: string;
	/** `research`: the note it became. */
	resultNoteId?: string | null;
	/** Why the utterance was last declined, and when (the plan learns from it). */
	lastDecline?: { readonly reason: string; readonly at: number } | null;
	/** What it is about, as the plan names it: in a talk, said while the user is on that topic. */
	readonly topic?: string;
	/**
	 * `talk` only: the user came back after a while, and these are what the agent told the
	 * conversation meanwhile that the user has not answered (its promised reports, an assignee's
	 * question). The line gathers them once; `minutes` is how long the user was away.
	 */
	readonly away?: {
		readonly minutes: number;
		readonly lines: readonly string[];
	};
}

/**
 * What outlives the process (the host saves it and passes it back at start): what was promised to
 * the user and not finished — research asked for or promised (queued or running), results and
 * failures not told yet — and the user's wish for quiet. The rest is working memory and starts
 * anew. Running research comes back queued: its researcher did not survive the restart.
 */
export const AGENDA_SNAPSHOT_VERSION = 1;
export const agendaSnapshotSchema = z.strictObject({
	version: z.literal(AGENDA_SNAPSHOT_VERSION),
	forgotten: z.array(z.string().min(1)).optional(),
	at: z.number(),
	/** The id counter: ids made after a restore never collide with restored ones. */
	n: z.number().int().min(0),
	quiet: z.strictObject({
		speechUntil: z.number().nullable(),
		allUntil: z.number().nullable(),
	}),
	items: z
		.array(
			z.strictObject({
				id: z.string().min(1),
				kind: z.enum(["research", "talk"]),
				text: z.string(),
				refs: z.array(z.string()),
				value: z.number().int().min(1).max(5),
				reason: z.string(),
				requested: z.boolean(),
				promised: z.boolean(),
				noteId: z.string().nullable(),
				createdAt: z.number(),
				declines: z.number().int().min(0),
				report: reportRefSchema.optional(),
				checkedRequest: z.string().nullable().optional(),
				delegatedTo: z.string().optional(),
				question: z.string().nullable().optional(),
				progress: z.string().nullable().optional(),
				progressNotice: z.string().optional(),
				progressFor: z.string().optional(),
				developmentReview: z.string().optional(),
				// Read snapshots made before the 0.1.19-compatible encoding.
				away: returnSummarySchema.optional(),
			}),
		)
		.max(200),
});
export type AgendaSnapshot = z.infer<typeof agendaSnapshotSchema>;

/** Words in the conversation: the user's, the agent's reply, the agent's own speech. */
/** A tool the reply called, with what it got back (kept so the next reply sees what it did). */
export interface ReplyCall {
	readonly refs?: readonly string[];
	readonly name: string;
	readonly arguments: string;
	readonly content: string;
}

export interface Said {
	readonly id: string;
	readonly who: "user" | "reply" | "own";
	readonly text: string;
	readonly at: number;
	readonly refs: readonly string[];
	/** `reply`: the tools it called. */
	readonly calls?: readonly ReplyCall[];
}

/** What the host's memory knows about the user (eumenes_memory), cited `memory:<id>`. */
export interface KnownItem {
	readonly id: string;
	readonly text: string;
}

/**
 * A plan of the user's with a date (the host's L3), cited `plan:<ref>`. `dueAt` is an ISO date
 * (`2026-11-25`) or date and time; null when no date was named.
 */
export interface PlanRecord {
	readonly ref: string;
	readonly text: string;
	readonly dueAt: string | null;
}

/** A goal in one of the user's slots (the host's goals), cited `goal:<ref>`. */
export interface GoalRecord {
	readonly ref: string;
	readonly text: string;
	readonly state: string | null;
}

/** A disagreement between the user's words and an earlier record, not settled yet: `conflict:<ref>`. */
export interface ConflictRecord {
	readonly ref: string;
	readonly text: string;
}

/**
 * The question ledger: what the agent asked and what became of it. `asked` waits for an answer,
 * `answered` is known, `declined` is what the user would not say, `deferred` is "later". The agent
 * does not ask about an attribute that has any of these.
 */
export const questionStates = [
	"asked",
	"answered",
	"declined",
	"deferred",
] as const;
export type QuestionState = (typeof questionStates)[number];
export interface QuestionRecord {
	readonly attribute: string;
	readonly state: QuestionState;
}

/** Which call the host fills its records for: it picks what bears on that call (spec §5.4). */
export type AgendaCall =
	| { readonly purpose: "plan" }
	| {
			readonly purpose: "compose";
			readonly item: {
				readonly id?: string;
				readonly kind: AgendaKind;
				readonly text: string;
				readonly topic: string | null;
			};
	  }
	| { readonly purpose: "ask_check"; readonly asks: readonly string[] };

/**
 * What the host selects for a call besides the memory (`AgendaDeps.known`): the plans near their
 * date, the goals in their slots, unresolved conflicts, the question ledger. Each list is what bears
 * on the call, short; records that are excluded, suppressed or under review are left out (the
 * marks, `AgendaMarks`, are a second guard).
 */
export interface AgendaRecords {
	readonly plans?: readonly PlanRecord[];
	readonly goals?: readonly GoalRecord[];
	readonly conflicts?: readonly ConflictRecord[];
	readonly questions?: readonly QuestionRecord[];
}

/**
 * Marks the host keeps on its records, read whenever the agent chooses what to do. Refs are the
 * ones items cite (`memory:<id>`, `plan:<ref>`, `goal:<ref>`, `note:<id>`, a said id).
 * - `underReview`: records that were corrected. What rests on them (items, and notes made from
 *   them) is not written or said until the host clears the mark; it stays on the list.
 * - `suppressedRefs`, `suppressedTopics`: "do not bring that up". What rests on those refs, or
 *   speaks of those topic words, is not planned, researched, written or said, and is dropped.
 */
export interface AgendaMarks {
	readonly underReview?: readonly string[];
	readonly suppressedRefs?: readonly string[];
	readonly suppressedTopics?: readonly string[];
}

/** A note the researcher wrote (a Markdown document in the host's store), cited `note:<id>`. */
export const developmentReportSchema = z.strictObject({
	version: z.literal(1),
	work: z.string().trim().min(1).max(600),
	targetRevision: z.string().min(1).max(160).nullable(),
	checks: z
		.array(
			z.strictObject({
				scope: z.string().trim().min(1).max(160),
				status: z.enum(["passed", "failed", "not_run", "unknown"]),
				source: z.enum(["observed", "assignee", "unavailable"]),
				evidenceRefs: z.array(z.string().min(1).max(160)).max(8),
			}),
		)
		.min(1)
		.max(8),
	remaining: z.array(z.string().trim().min(1).max(240)).max(8),
});
export type DevelopmentReport = z.infer<typeof developmentReportSchema>;

export interface NoteRef {
	readonly revision?: string;
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly at: number;
	readonly refs: readonly string[];
	readonly development?: DevelopmentReport;
}

/** The user's wish for quiet: speech only, or everything (research and planning too). */
export type QuietScope = "speech" | "all";
export interface Quiet {
	speechUntil: number | null;
	allUntil: number | null;
}

export type AgendaTicket =
	| {
			readonly id: string;
			readonly kind: "research";
			readonly itemId: string;
			readonly text: string;
			readonly requested: boolean;
			readonly promised: boolean;
			readonly refs: readonly string[];
			readonly at: number;
			/** Work for this toolchain (found through find_toolchain) instead of research. */
			readonly delegatedTo?: string;
	  }
	| {
			readonly id: string;
			readonly kind: "speak";
			readonly reportRefs?: readonly ReportRef[];
			readonly developmentReview?: string;
			readonly itemId: string;
			readonly itemKind: "ask" | "talk";
			readonly utterance: string;
			/** The feeling it is said with (voice tone, motion); null: the host decides. */
			readonly emotion: EmotionEmoji | null;
			readonly noteId: string | null;
			readonly refs: readonly string[];
			readonly at: number;
	  };

export interface StepHost {
	/** When supplied, dig only on a permitted step. Omit for automatic digging after new input. */
	readonly allowDig?: boolean;
	/** Next regular plan, even when speech is quiet. The host advances it after a completed plan. */
	readonly periodicPlanAt?: number;
	/** One earlier review requested by the host. Consumed by the host, not persisted or treated as new input. */
	readonly reviewAt?: number;
	/** Typing, a reply being made or speech being read out: nothing is planned or said. */
	readonly busy: boolean;
	/**
	 * The conversation is not the one on screen: nothing is planned, and only what was promised
	 * (a report of work the user asked for, an assignee's question) is said there.
	 */
	readonly promisedOnly?: boolean;
	/** Durable owner controls are distinct from this conversation's own quiet period. */
	readonly speechStopped?: boolean;
	readonly requestsOnly?: boolean;
}

export interface CallRecord {
	readonly purpose: "plan" | "check" | "ask_check" | "compose";
	readonly at: number;
	readonly model: string;
	readonly latencyMs: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	/** Did the call change anything (a plan added or dropped, a compose produced speech)? */
	readonly changed: boolean;
	readonly code: "applied" | "stale" | "failed" | "aborted";
}

export interface PlanOutcome {
	readonly trigger: "scheduled" | "dig" | "reconsideration";
	readonly added: readonly AgendaItem[];
	readonly dropped: readonly string[];
	readonly rejected: readonly string[];
	readonly reasons: readonly string[];
	readonly call: CallRecord;
	readonly goalWork?: { readonly contextId: string } & GoalWorkPlan;
}

/** The host supplies an authorized view of the current conversation's goals and memory. */
export interface AgendaGoalContext {
	readonly id: string;
	readonly designWorkspace: string;
	readonly goals: readonly {
		readonly id: string;
		readonly revision: number;
		readonly desiredState: string;
		readonly priority: number;
		readonly progress: string | null;
		readonly phase: "prepare" | "wait" | "execute";
		readonly designNoteId: string | null;
		readonly authorization: {
			readonly toolchainRevisionId: string;
			readonly workspace: string;
			readonly impact: string;
		} | null;
	}[];
	readonly memory: readonly KnownItem[];
	readonly toolchains: readonly {
		readonly revisionId: string;
		readonly description: string;
	}[];
}

export interface ComposeOutcome {
	readonly itemId: string;
	readonly declined: string | null;
	readonly rejected: readonly string[];
	readonly call: CallRecord;
}

/** Before a research starts: is its theme new, partly covered (narrowed) or already covered? */
export interface CheckOutcome {
	readonly itemId: string;
	readonly verdict: "new" | "partial" | "covered" | "failed";
	readonly coveredBy: string | null;
	/** What is asked of the researcher (narrowed when partly covered). */
	readonly request: string | null;
	readonly reason: string;
	readonly call: CallRecord;
}

/** A question not asked: in meaning, asked already or answered already (wording aside). */
export interface AskRepeat {
	readonly itemId: string;
	readonly text: string;
	readonly verdict: "asked" | "answered";
	readonly reason: string;
}

export interface StepOutcome {
	readonly at: number;
	readonly skipped: "stopped" | null;
	readonly plan: PlanOutcome | null;
	readonly check: CheckOutcome | null;
	/** Questions dropped as repeats (checked when planned and before they are asked). */
	readonly repeats: readonly AskRepeat[];
	readonly compose: ComposeOutcome | null;
	readonly tickets: readonly AgendaTicket[];
}

// ------------------------------------------------------------------ model outputs

export const planSchema = z.strictObject({
	add: z
		.array(
			z.strictObject({
				kind: z.enum(agendaKinds),
				text: z.string(),
				refs: z.array(z.string()).max(6),
				value: z.number().int().min(1).max(5),
				reason: z.string(),
				/** What it is about, a short name; the same name for the same topic. */
				topic: z.string(),
			}),
		)
		.max(7),
	drop: z.array(z.strictObject({ id: z.string(), reason: z.string() })).max(8),
	/** The topic of the user's latest words, by the same kind of name ("" with no talk). */
	focus: z.string(),
});
export type PlanOutput = z.infer<typeof planSchema>;

export const goalPlanSchema = planSchema.extend({
	add: planSchema.shape.add.max(0),
	drop: planSchema.shape.drop.max(0),
	goalWork: z.strictObject({
		analysis: z.string().trim().min(1).max(800),
		delegation: z
			.strictObject({
				goalId: z.string(),
				goalRevision: z.number().int().positive(),
				toolchainRevisionId: z.string(),
				memoryIds: z.array(z.string()).max(20),
				request: z.strictObject({
					task: z.string().trim().min(1).max(40),
					prompt: z.string().trim().min(1).max(8000),
				}),
			})
			.nullable(),
	}),
});
export type GoalWorkPlan = z.infer<typeof goalPlanSchema>["goalWork"];

export const checkSchema = z.strictObject({
	verdict: z.enum(["new", "partial", "covered"]),
	coveredBy: z.string().nullable(),
	request: z.string().nullable(),
	reason: z.string(),
});
export type CheckOutput = z.infer<typeof checkSchema>;

export const askCheckSchema = z.strictObject({
	verdicts: z.array(
		z.strictObject({
			id: z.string(),
			verdict: z.enum(["new", "asked", "answered"]),
			reason: z.string(),
		}),
	),
});
export type AskCheckOutput = z.infer<typeof askCheckSchema>;

/**
 * Above this share of shared character pairs, a research is the same theme as an earlier one
 * without asking: only near copies. A new angle on a theme (the glycine in milk after its
 * tryptophan, 0.39) goes on to the check, which reads meaning (user, 2026-11-09).
 */
export const SAME_THEME_OVERLAP = 0.6;
/**
 * A request on the same words of the user's as the agent's own research running is that research
 * only when its theme shares this much with it too: words that ran on (an answer to a question of
 * the agent's, then another wish) do not make another wish the same one. The live case of
 * 2026-11-29 shared 0.47; unrelated themes share next to nothing.
 */
export const RUNNING_THEME_OVERLAP = 0.3;
/**
 * Notes this new are compared with a new research in code; an older one may be out of date
 * (tomorrow's weather, this week's news, another day's showings), and whether it still answers is
 * for the check to read (review 2026-11-10 evening 3.4).
 */
export const NOTE_FRESH_MS = 24 * 3_600_000;

export const composeSchema = z.strictObject({
	reportRefs: z.array(reportRefSchema).max(1).optional(),
	utterance: z.string().nullable(),
	/** The feeling the utterance is said with (null when declining). */
	emotion: z.enum(emotionEmojis).nullable(),
	decline: z.string().nullable(),
	/**
	 * What the writer says of its own utterance (review 2026-11-10 evening: code read "どちら" and
	 * "あと、" as an either-or or a second question, and refused "ご出身はどちらですか？", "そのあと、
	 * どうなりましたか？"): how many things it asks the user (0: none), and whether it has them pick
	 * one of the options it gives (A or B).
	 */
	questions: z.number().int().min(0).max(9),
	choice: z.boolean(),
});
export type ComposeOutput = z.infer<typeof composeSchema>;
