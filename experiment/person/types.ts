import type { ReportRef } from "../../src/contracts/ports.ts";
import type { DevelopmentReport } from "../../src/agenda/contracts.ts";
import { z } from "zod";
import type { ReasoningEffort } from "openai/resources/shared";

export const origins = [
	"user",
	"web",
	"feed",
	"sandbox",
	"hypothesis",
	"self_thought",
	"verified",
] as const;
export type Origin = (typeof origins)[number];

export const memorySubjects = ["user", "self"] as const;
export type MemorySubject = (typeof memorySubjects)[number];

export const interestAxes = ["user", "self", "bridge"] as const;
export type InterestAxis = (typeof interestAxes)[number];

export const interestStatuses = [
	"seed",
	"active",
	"saturated",
	"dormant",
] as const;
export type InterestStatus = (typeof interestStatuses)[number];

export const driveStages = [
	"memory",
	"think",
	"curiosity",
	"knowledge",
	"ask",
	"dev",
] as const;
export type DriveStage = (typeof driveStages)[number];

export const askDraftKinds = ["question", "proposal", "share"] as const;
export type AskDraftKind = (typeof askDraftKinds)[number];

export interface MemoryEntry {
	readonly id: string;
	readonly at: number;
	readonly subject: MemorySubject;
	readonly kind?: "preference" | "suggestion";
	readonly origin: Origin;
	readonly text: string;
	readonly key?: string;
	readonly wiki?: { readonly id: string; readonly revision: string };
	readonly supersededBy?: string;
	readonly tags: readonly string[];
	readonly refs: readonly string[];
	readonly forgotten?: boolean;
}

export interface UserUnknown {
	readonly id: string;
	readonly topic: string;
	readonly question: string;
	readonly why: string;
	readonly status: "open" | "answered" | "dismissed";
	readonly createdAt: number;
	readonly updatedAt: number;
}

export const knowledgeUnknownStatuses = [
	"open",
	"pursue",
	"resolved",
	"dismissed",
] as const;
export type KnowledgeUnknownStatus = (typeof knowledgeUnknownStatuses)[number];

export interface KnowledgeUnknown {
	readonly id: string;
	readonly topic: string;
	readonly question: string;
	readonly why: string;
	readonly sourceWikiId: string | null;
	readonly sourceRef: string | null;
	readonly interestId: string | null;
	readonly status: KnowledgeUnknownStatus;
	readonly verdictReason?: string;
	readonly resolvedByWikiId?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface InterestNode {
	readonly id: string;
	readonly topic: string;
	readonly why: string;
	readonly axis: InterestAxis;
	readonly status: InterestStatus;
	readonly origin: Origin;
	readonly derivedFrom: string | null;
	readonly steps: number;
	readonly staleSteps: number;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly notes: readonly string[];
}

export interface ConversationState {
	readonly speechDelay?: { readonly userId: string; readonly until: number };
	readonly quiet?: Partial<Record<"manual" | "timed" | "away", number>>;
	readonly wait?: {
		// Only partner/listen are continuing agreements. A question or
		// uncertain classification guards just the current exchange.
		readonly mode: "partner" | "listen" | "question" | "unconfirmed";
		readonly sourceId: string;
		readonly until: string;
	};
}

export interface Research {
	readonly web?: true;
	// A check selected after answering has no promised delivery.
	readonly verification?: true;
	readonly notify?: "completion" | "return" | "asked";
	readonly notifyAt?: number;
	readonly quote?: string;
	readonly files?: readonly string[];
	readonly returned?: boolean;
	readonly id: string;
	readonly goal: string;
	readonly userTurnId?: string;
	readonly waitUntil?: number;
	readonly next?: string;
	// The plan may rely on sources outside the last four retained snippets.
	readonly localRefs?: readonly string[];
	readonly evidence?: readonly GatheredEvidence[];
}

export interface GatheredEvidence {
	readonly file?: {
		readonly path: string;
		readonly version: string;
		readonly complete: boolean;
	};
	readonly tool: string;
	readonly summary: string;
	readonly snippet: string;
	// Withdrawal dependencies are distinct from external corroboration.
	readonly localRefs?: readonly string[];
	readonly sources?: readonly string[];
}

export interface Finding {
	readonly id: string;
	readonly revision: string;
	readonly title: string;
	readonly summary: string;
	readonly change: string;
	readonly refs: readonly string[];
}

export interface WikiMeta {
	readonly revision?: string;
	readonly id: string;
	readonly title: string;
	readonly tags: readonly string[];
	readonly origins: readonly Origin[];
	readonly refs: readonly string[];
	readonly openQuestions: readonly string[];
	readonly summary: string;
	readonly updatedAt: number;
}

export interface WikiNote extends WikiMeta {
	readonly body: string;
}

export interface FeedSource {
	readonly id: string;
	readonly name: string;
	readonly url: string;
	readonly enabled: boolean;
	readonly lastCheckedAt: number | null;
	readonly lastError: string | null;
}

export interface FeedItem {
	readonly id: string;
	readonly feedId: string;
	readonly feedName: string;
	readonly title: string;
	readonly url: string;
	readonly summary: string;
	readonly publishedAt: number | null;
	readonly fetchedAt: number;
	readonly read: boolean;
}

export const devProposalStatuses = [
	"pending",
	"approved",
	"rejected",
	"completed",
] as const;
export type DevProposalStatus = (typeof devProposalStatuses)[number];

export interface Approval {
	readonly source: "command" | "message";
	readonly sourceId: string;
	readonly proposalId: string;
	readonly scope: string;
	readonly workspace: string;
	readonly expiresAt: number;
}

export interface DevProposal {
	readonly approval?: Approval;
	readonly operations?: readonly {
		readonly action: "write" | "run";
		readonly path: string;
	}[];
	readonly result?: {
		readonly revision: string;
		readonly development: DevelopmentReport;
	};
	readonly id: string;
	readonly title: string;
	readonly goal: string;
	readonly plan: string;
	readonly interestId: string | null;
	readonly status: DevProposalStatus;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly decisionReason?: string;
	readonly resultSummary?: string;
	readonly files?: readonly string[];
}

export interface AskDraft {
	readonly userTurnId?: string | null;
	readonly verifiesReply?: string;
	readonly notBefore?: number;
	readonly id: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly kind: AskDraftKind;
	readonly topic: string;
	readonly text: string;
	readonly whyForUser: string;
	readonly origin: Origin;
	readonly refs: readonly string[];
	readonly interestId: string | null;
	readonly proposalId?: string;
	readonly finding?: Finding;
	readonly report?: ReportRef;
	readonly request?: Omit<
		Research,
		"next" | "evidence" | "waitUntil" | "files"
	>;
	readonly status: "draft" | "sending" | "spoken" | "dropped";
	readonly holds?: number;
	readonly decisionReason?: string;
}

export type SpeechPurpose = "question" | "permission" | "share" | "report";

export interface ChatTurn {
	readonly replyTo?: string;
	// A receipt only. No subject, source text, value or lookup key.
	readonly withdrawalCompleted?: true;
	readonly askId?: string;
	readonly purpose?: SpeechPurpose;
	readonly proposalId?: string;
	readonly report?: ReportRef;
	readonly resolution?: {
		readonly questionTurnId: string;
		readonly replyTurnId: string;
		readonly status: "answered" | "deferred" | "declined";
	};
	readonly id: string;
	readonly role: "user" | "assistant" | "proactive";
	readonly text: string;
	readonly at: number;
	readonly refs: readonly string[];
}

export type UsageLayer = DriveStage | "executive" | "search" | "gate";

export interface UsageRow {
	readonly at: number;
	readonly layer: UsageLayer;
	readonly model: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly reasoningTokens: number | null;
	readonly usd: number;
	readonly requestId: string;
}

export interface PersonConfig {
	readonly dataDir: string;
	readonly model: string;
	readonly driveEffort: ReasoningEffort;
	readonly executiveEffort: ReasoningEffort;
	readonly maxUsd: number;
	readonly speakIntervalSec: number;
	readonly maxUnanswered: number;
	readonly stepDelayMs: number | null;
	readonly feedIntervalMs: number;
	readonly quietDrive: boolean;
	readonly maxDriveToolRounds: number;
}

export const defaultPersonConfig = (dataDir: string): PersonConfig => ({
	dataDir,
	model: "claude-haiku-5-5",
	driveEffort: "low",
	executiveEffort: "medium",
	maxUsd: 100,
	speakIntervalSec: 25,
	maxUnanswered: 2,
	stepDelayMs: null,
	feedIntervalMs: 10 * 60_000,
	quietDrive: false,
	maxDriveToolRounds: 4,
});

export type DriveTrigger =
	| "start"
	| "think"
	| "fixed"
	| "research"
	| "input"
	| "approval"
	| "seed"
	| "material"
	| "resume"
	| "retry"
	| "withdrawal";

export type DriveEvent =
	| {
			readonly type: "drive_start";
			readonly trigger?: DriveTrigger;
			readonly at: number;
			readonly interestId: string | null;
			readonly topic: string | null;
	  }
	| {
			readonly type: "drive_stage";
			readonly rejection?:
				| "unrelated"
				| "verification_unavailable"
				| "invalid_source"
				| "unavailable_task"
				| "invalid_question"
				| "invalid_interest"
				| "missing_source";
			readonly rejectedInterest?: {
				readonly shown: boolean;
				readonly exists: boolean;
				readonly axis: InterestAxis | null;
				readonly origin: Origin | null;
				readonly status: InterestStatus | null;
				readonly initiative: ThinkDecisionOutput["initiative"];
				readonly privateTurn: boolean;
			};
			readonly turn?: {
				readonly wait: NonNullable<ConversationState["wait"]>["mode"] | null;
				readonly sourceValid: boolean | null;
				readonly withheld?:
					| "invalid_source"
					| "waiting"
					| "work_unrelated"
					| "no_candidate"
					| "not_grounded"
					| "unavailable";
				readonly speech: "question" | "share" | null;
			};
			readonly at: number;
			readonly stage: DriveStage;
			readonly summary: string;
	  }
	| {
			readonly type: "drive_tool";
			readonly at: number;
			readonly stage: DriveStage;
			readonly name: string;
			readonly summary: string;
			readonly blocked?: boolean;
	  }
	| {
			readonly type: "drive_thought";
			readonly at: number;
			readonly stage: DriveStage;
			readonly text: string;
			readonly userFocus?: string;
	  }
	| {
			readonly type: "drive_done";
			readonly requested?: ThinkDecisionOutput["nextAction"] | "verify";
			readonly executed?: ThinkDecisionOutput["nextAction"] | "verify";
			readonly independent?: boolean;
			readonly at: number;
			readonly rested: boolean;
			readonly aborted: boolean;
			readonly rounds: number;
	  }
	| {
			readonly type: "drive_scheduled";
			readonly at: number;
			readonly personalAt?: number;
			readonly nextThinkAt: number | null;
			readonly source: "think" | "fixed" | "research" | "input";
	  }
	| {
			readonly type: "drive_error";
			readonly at: number;
			readonly message: string;
			readonly backoffMs: number;
	  }
	| {
			readonly type: "feed_update";
			readonly at: number;
			readonly feedCount: number;
			readonly newItems: number;
			readonly errors: readonly string[];
	  }
	| {
			readonly type: "dev_proposed";
			readonly at: number;
			readonly id: string;
			readonly title: string;
			readonly goal: string;
	  }
	| {
			readonly type: "dev_approved";
			readonly at: number;
			readonly id: string;
			readonly title: string;
	  }
	| {
			readonly type: "dev_rejected";
			readonly at: number;
			readonly id: string;
			readonly title: string;
			readonly reason: string;
	  }
	| {
			readonly type: "dev_completed";
			readonly at: number;
			readonly id: string;
			readonly title: string;
			readonly summary: string;
	  }
	| {
			readonly type: "ask_created";
			readonly earliestAt?: number;
			readonly notBefore?: number;
			readonly at: number;
			readonly id: string;
			readonly kind: AskDraftKind;
			readonly topic: string;
			readonly text: string;
	  }
	| {
			readonly type: "ask_spoken";
			readonly at: number;
			readonly id: string;
			readonly kind: AskDraftKind;
			readonly utterance: string;
			readonly reason: string;
	  }
	| {
			readonly type: "ask_dropped";
			readonly at: number;
			readonly id: string;
			readonly reason: string;
	  }
	| {
			readonly type: "ask_held";
			readonly at: number;
			readonly id: string;
			readonly reason: string;
	  }
	| {
			readonly type: "knowledge_unknown_added";
			readonly at: number;
			readonly id: string;
			readonly topic: string;
			readonly question: string;
			readonly sourceRef: string | null;
	  }
	| {
			readonly type: "knowledge_unknown_triaged";
			readonly at: number;
			readonly id: string;
			readonly topic: string;
			readonly status: KnowledgeUnknownStatus;
			readonly reason: string;
	  }
	| {
			readonly type: "user_turn_start";
			readonly at: number;
			readonly text: string;
	  }
	| {
			readonly type: "executive_tool";
			readonly at: number;
			readonly name: string;
			readonly summary: string;
	  }
	| {
			readonly type: "user_turn_end";
			readonly at: number;
			readonly reply: string;
	  }
	| {
			readonly type: "quiet_changed";
			readonly reason?: "manual" | "timed" | "away" | "returned" | "expired";
			readonly at: number;
			readonly until: number | null;
	  }
	| {
			readonly type: "paused_changed";
			readonly at: number;
			readonly paused: boolean;
	  }
	| {
			readonly type: "budget_stop";
			readonly at: number;
			readonly spentUsd: number;
			readonly limitUsd: number;
	  };

// ---- Structured Output Schemas (OpenAI strict mode: use .nullable(), not .optional()) ----

// Only a user statement can supply a preference or suggestion. Constrain
// these combinations at generation time so valid suggestions are not lost.
const memoryFields = {
	text: z.string().min(1).max(300),
	replaceId: z.string().nullable(),
	tags: z.array(z.string().min(1).max(40)).max(5),
	refs: z.array(z.string().min(1).max(160)).max(5),
};
export const memoryConsolidationSchema = z.strictObject({
	summary: z.string(),
	upserts: z
		.array(
			z.union([
				z.strictObject({
					subject: z.literal("user"),
					kind: z.enum(["preference", "suggestion"]).nullable().prefault(null),
					origin: z.literal("user"),
					...memoryFields,
				}),
				z.strictObject({
					subject: z.literal("self"),
					kind: z.null().prefault(null),
					origin: z.enum(origins),
					...memoryFields,
				}),
			]),
		)
		.max(6),
	newUnknowns: z
		.array(
			z.strictObject({
				topic: z.string().min(1).max(80),
				question: z.string().min(1).max(200),
				why: z.string().min(1).max(200),
			}),
		)
		.max(3),
	resolvedUnknownIds: z.array(z.string().min(1)).max(5),
});
export type MemoryConsolidationOutput = z.infer<
	typeof memoryConsolidationSchema
>;

export const thinkDecisionSchema = z.strictObject({
	// Defaults support replaying decisions produced before scheduling existed.
	nextThinkInSec: z.number().int().min(1).max(86400).prefault(8),
	workSourceId: z.string().nullable().prefault(null),
	// Missing on old decisions: a rejected, stale request has no valid retry.
	waitForInput: z.boolean().nullable().prefault(null),
	initiative: z
		.enum(["self", "suggestion", "request"])
		.nullable()
		.default(null),
	// Existing saved decisions without speech continue down the specialist path.
	speech: z
		.strictObject({
			kind: z.enum(["question", "share"]),
			topic: z.string().trim().min(1).max(100),
			text: z.string().trim().min(1).max(240),
			refs: z.array(z.string().min(1).max(160)).max(4),
		})
		.nullable()
		.default(null),
	thought: z.string().min(1).max(500),
	userFocus: z.string().max(300),
	nextAction: z.enum(["curiosity", "knowledge", "ask", "dev", "rest"]),
	targetInterestId: z.string().nullable(),
	targetKnowledgeUnknownId: z.string().nullable(),
	goal: z.string().max(300),
});
export type ThinkDecisionOutput = z.infer<typeof thinkDecisionSchema>;

const interestSpawn = z.strictObject({
	topic: z.string().min(1).max(120),
	why: z.string().min(1).max(300),
	axis: z.enum(interestAxes),
	derivedFrom: z.string().nullable(),
	origin: z.enum([
		"user",
		"web",
		"feed",
		"sandbox",
		"self_thought",
		"hypothesis",
	]),
});
const maxSpawns = 4;
export const curiosityOutputSchema = z.strictObject({
	interpretation: z.string().min(1).max(500),
	spawns: z.array(interestSpawn).max(maxSpawns),
	updates: z
		.array(
			z.strictObject({
				id: z.string().min(1),
				status: z.enum(interestStatuses).nullable(),
				why: z.string().nullable(),
				note: z.string().nullable(),
			}),
		)
		.max(4),
	knowledgeUnknownTriages: z
		.array(
			z.strictObject({
				id: z.string().min(1),
				decision: z.enum(["pursue", "dismiss"]),
				reason: z.string().min(1).max(200),
			}),
		)
		.max(6),
});
export type CuriosityOutput = z.infer<typeof curiosityOutputSchema>;

// A private investigation can start from something the user said, but
// cannot establish a new interest on the user's behalf.
export const independentCuriosityOutputSchema = curiosityOutputSchema.extend({
	spawns: z
		.array(
			interestSpawn.extend({
				axis: interestSpawn.shape.axis.exclude(["user"]),
			}),
		)
		.max(maxSpawns),
});

export const knowledgeEditorialSchema = z.strictObject({
	advanced: z.boolean().prefault(false),
	reflection: z.string().min(1).max(400),
	decision: z.enum(["new_note", "update_existing", "skip"]),
	reason: z.string().min(1).max(300),
	targetWikiId: z.string().nullable(),
	newTopicId: z.string().nullable(),
	newTitle: z.string().nullable(),
	relatedWikiIds: z.array(z.string().min(1).max(80)).max(5),
	whatToInclude: z.array(z.string().min(1).max(160)).max(5),
	whatToOmit: z.array(z.string().min(1).max(160)).max(4),
	newUnknowns: z
		.array(
			z.strictObject({
				topic: z.string().min(1).max(100),
				question: z.string().min(1).max(240),
				why: z.string().min(1).max(220),
				sourceRef: z.string().nullable(),
			}),
		)
		.max(3),
	resolvedUnknownIds: z.array(z.string().min(1)).max(4),
	dismissedUnknowns: z
		.array(
			z.strictObject({
				id: z.string().min(1),
				reason: z.string().min(1).max(200),
			}),
		)
		.max(4),
});
export type KnowledgeEditorialOutput = z.infer<typeof knowledgeEditorialSchema>;

export const knowledgeNoteDraftSchema = z.strictObject({
	title: z.string().min(1).max(120),
	summary: z.string().min(1).max(220),
	body: z.string().min(1).max(3_500),
	tags: z.array(z.string().min(1).max(40)).max(8),
	origins: z.array(z.enum(origins)).min(1).max(5),
	refs: z.array(z.string().min(1).max(200)).max(12),
	openQuestions: z.array(z.string().min(1).max(200)).max(5),
	append: z.boolean(),
});
export type KnowledgeNoteDraftOutput = z.infer<typeof knowledgeNoteDraftSchema>;

export const askDraftOutputSchema = z.strictObject({
	reason: z.string().max(300),
	drafts: z
		.array(
			z.strictObject({
				kind: z.enum(askDraftKinds),
				topic: z.string().min(1).max(100),
				text: z.string().min(1).max(400),
				whyForUser: z.string().min(1).max(240),
				origin: z.enum(origins),
				refs: z.array(z.string().min(1).max(160)).max(6),
			}),
		)
		.max(3),
	devProposal: z
		.strictObject({
			title: z.string().min(1).max(120),
			goal: z.string().min(1).max(300),
			plan: z.string().min(1).max(600),
			operations: z
				.array(
					z.strictObject({
						action: z.enum(["write", "run"]),
						path: z.string().min(1).max(160),
					}),
				)
				.min(1)
				.max(12),
		})
		.nullable(),
});
export type AskDraftOutput = z.infer<typeof askDraftOutputSchema>;

export const askGateSchema = z.strictObject({
	purpose: z.enum(["question", "permission", "share", "report"]).nullable(),
	decision: z.enum(["speak", "hold", "drop"]),
	selectedId: z.string().nullable(),
	utterance: z.string().nullable(),
	dropIds: z.array(z.string().min(1)).max(6),
	reason: z.string(),
});
export type AskGateOutput = z.infer<typeof askGateSchema>;

export const correctionGateSchema = askGateSchema.extend({
	correctsReply: z.boolean(),
});

export const shareGateSchema = z.strictObject({
	decision: z.enum(["speak", "hold", "drop"]),
	utterance: z.string().nullable(),
	reason: z.string(),
});
export type ShareGateOutput = z.infer<typeof shareGateSchema>;

export interface DriveStatus {
	readonly running: boolean;
	readonly lastStage: DriveStage | null;
	readonly lastStepAt: number | null;
	readonly nextThinkAt: number | null;
	readonly lastThought: string | null;
	readonly lastUserFocus: string | null;
	readonly lastInterestTopic: string | null;
	readonly recentActions: readonly string[];
	readonly lastError: string | null;
}

export interface ToolSpec {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

export interface ToolCallRequest {
	readonly id: string;
	readonly name: string;
	readonly arguments: string;
}

export interface SearchSource {
	readonly title: string;
	readonly url: string;
}

export interface WebSearchResult {
	readonly summary: string;
	readonly sources: readonly SearchSource[];
}

export interface SandboxRunResult {
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	readonly aborted: boolean;
	readonly stdout: string;
	readonly stderr: string;
	readonly durationMs: number;
}
