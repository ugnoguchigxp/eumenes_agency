import { z } from "zod";
import { localEvidenceRefs } from "./turn.ts";
import { evidenceRefs } from "./evidence.ts";
import {
	knowledgeEditorialSchema,
	thinkDecisionSchema,
	type Research,
	type ChatTurn,
	type GatheredEvidence,
	type Finding,
} from "./types.ts";
import type { PersonStore } from "./store.ts";

export const think = thinkDecisionSchema.extend({
	targetResearchId: z.string().nullable(),
});
export const progress = z.strictObject({
	status: z.enum(["complete", "partial", "failed", "continue"]),
	summary: z.string().trim().min(1).max(400),
	remaining: z.string().max(240),
	waitMinutes: z.number().int().min(0).max(43200),
});
export type Progress = z.infer<typeof progress>;
export const editorial = knowledgeEditorialSchema.extend({ progress });

const request = z.object({
	goal: z.string().trim().min(1).max(300),
	quote: z.string().trim().min(1),
	resumeId: z.string().nullable().optional(),
	cancel: z.boolean().optional(),
});

export function accept(store: PersonStore, user: ChatTurn, args: unknown) {
	const { goal, quote, resumeId, cancel } = request.parse(args);
	if (
		user.role !== "user" ||
		!user.text.includes(quote) ||
		store.latestUserId() !== user.id
	)
		throw new Error("current_request_required");
	const items = store.research();
	const prior = items.find((r) => r.id === resumeId);
	if (resumeId && !prior) throw new Error("unknown_research");
	if (cancel) {
		if (!prior) throw new Error("research_id_required");
		store.saveResearch(items.filter((r) => r !== prior));
		return { cancelled: prior.id };
	}
	if (!prior?.userTurnId && items.filter((r) => r.userTurnId).length >= 4)
		throw new Error("research_queue_full");
	const active: Research = {
		...prior,
		id: prior?.id ?? crypto.randomUUID(),
		goal: prior?.userTurnId ? prior.goal : goal,
		userTurnId: prior?.userTurnId ?? user.id,
		waitUntil: 0,
	};
	store.saveResearch([...items.filter((r) => r !== prior), active]);
	return {
		id: active.id,
		status: "queued",
		retainedSources: active.evidence?.length ?? 0,
	};
}

export function settle(
	store: PersonStore,
	task: Research,
	evidence: readonly GatheredEvidence[],
	at: number,
	finding?: Finding,
	decision?: Progress,
) {
	const items = store.research();
	if (!items.includes(task)) return;
	const others = items.filter((r) => r !== task);
	const localRefs = localEvidenceRefs(evidence, finding?.id, task.localRefs);
	if (localRefs.some((ref) => store.isSuppressed(ref))) return;
	if (decision?.status === "continue") {
		store.saveResearch([
			...others,
			{
				...task,
				next: decision.remaining,
				...(localRefs.length ? { localRefs } : {}),
				// Zero means immediately eligible. Let the normal Think schedule
				// apply instead of creating an overdue deadline every step.
				waitUntil: decision.waitMinutes
					? at + decision.waitMinutes * 60_000
					: 0,
				evidence: evidence.slice(-4),
			},
		]);
		return;
	}
	const status = decision?.status ?? "failed";
	const prefix = {
		complete: "調査結果",
		partial: "途中まで確認",
		failed: "調査未達",
	}[status];
	const refs = evidenceRefs(evidence);
	const report = {
		requestId: task.id,
		resultRef: finding ? "note:" + finding.id : "research:" + task.id,
		resultRevision: finding?.revision ?? crypto.randomUUID(),
	};
	const { ask } = store.enqueueAsk({
		report,
		...(finding ? { finding } : {}),
		request: {
			id: task.id,
			goal: task.goal,
			userTurnId: task.userTurnId!,
			...(localRefs.length ? { localRefs } : {}),
		},
		kind: "share",
		topic: task.goal,
		text: [
			prefix +
				"　" +
				(decision?.summary ?? "裏付けとなる資料を取得できませんでした。"),
			decision?.remaining,
		]
			.filter(Boolean)
			.join("\n"),
		whyForUser: "引き受けた調査の報告",
		origin: refs.length ? "web" : "self_thought",
		refs: [task.userTurnId!, ...localRefs, ...refs],
		at,
	});
	if (ask) store.saveResearch(others);
	return ask;
}
