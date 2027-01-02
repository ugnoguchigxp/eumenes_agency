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
	web: z.boolean().optional(),
	resumeId: z.string().nullable().optional(),
	cancel: z.boolean().optional(),
	revise: z.boolean().optional(),
	notify: z.enum(["completion", "return", "asked"]).optional(),
	notifyAt: z.iso.datetime({ offset: true }).nullish(),
	files: z.array(z.string().trim().min(1).max(240)).max(4).optional(),
});

export function accept(
	store: PersonStore,
	user: ChatTurn,
	args: unknown,
	canDelegateWeb = false,
) {
	const {
		goal,
		quote,
		web,
		resumeId,
		cancel,
		revise,
		notify,
		notifyAt,
		files,
	} = request.parse(args);
	if (
		user.role !== "user" ||
		!user.text.includes(quote) ||
		store.latestUserId() !== user.id ||
		store.isSuppressed(user.id)
	)
		throw new Error("current_request_required");
	if ((revise || cancel) && !resumeId) throw Error("research_id_required");
	const sameWebRequest = (r?: Research) => web && r?.web && r.goal === goal;
	// Reading drafts may move an invalidated result back to the queue.
	const ready =
		resumeId || web
			? store
					.draftAsks()
					.find((a) =>
						resumeId ? a.request?.id === resumeId : sameWebRequest(a.request),
					)?.request
			: undefined;
	const items = store.research();
	const queued = items.find((r) =>
		resumeId
			? r.id === resumeId
			: sameWebRequest(r) ||
				(r.userTurnId === user.id && r.quote === quote && r.goal === goal),
	);
	const prior = queued ?? ready;
	if (resumeId && !prior) throw Error("unknown_research");
	if (cancel) {
		if (!prior) throw Error("research_id_required");
		store.cancelReport(prior.id);
		store.saveResearch(items.filter((r) => r !== queued));
		return { cancelled: prior.id };
	}
	if (ready && !revise) return { id: ready.id, status: "ready" };
	// A later explicit request can take over a voluntary check in flight.
	// Reuse its job ID and give it normal report conditions.
	if (queued?.web && !queued.verification && !resumeId)
		return { id: queued.id, status: "queued", delegatedTo: "codex" };
	if (!queued?.userTurnId && items.filter((r) => r.userTurnId).length >= 4)
		throw Error("research_queue_full");
	const keep = !revise && queued;
	const deadline =
		notifyAt === null
			? undefined
			: notifyAt
				? Date.parse(notifyAt)
				: prior?.notifyAt;
	const waitingFor = files ?? queued?.files;
	const delegated = keep && keep.userTurnId ? keep.web : (web ?? prior?.web);
	if (delegated && !canDelegateWeb) throw Error("web_research_unavailable");
	if (delegated && waitingFor?.length)
		throw Error("web_research_requires_public_sources");
	const mode =
		notify ?? prior?.notify ?? (delegated ? "completion" : undefined);
	const active: Research = {
		id: prior?.id ?? crypto.randomUUID(),
		...(delegated ? { web: true } : {}),
		goal: keep && keep.userTurnId ? keep.goal : goal,
		quote: keep && keep.quote ? keep.quote : quote,
		userTurnId: keep && keep.userTurnId ? keep.userTurnId : user.id,
		...(!delegated && keep && keep.evidence ? { evidence: keep.evidence } : {}),
		...(!delegated && keep && keep.next ? { next: keep.next } : {}),
		...(!delegated && keep && keep.localRefs
			? { localRefs: keep.localRefs }
			: {}),
		...(mode ? { notify: mode } : {}),
		...(deadline !== undefined ? { notifyAt: deadline } : {}),
		...(waitingFor?.length ? { files: [...new Set(waitingFor)] } : {}),
		...(prior?.returned && mode === "return" && prior.notify === "return"
			? { returned: true }
			: {}),
		waitUntil: 0,
	};
	if (ready) store.cancelReport(ready.id);
	store.saveResearch([...items.filter((r) => r !== queued), active]);
	return {
		id: active.id,
		status: "queued",
		...(delegated ? { delegatedTo: "codex" } : {}),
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
		...(task.notifyAt !== undefined ? { notBefore: task.notifyAt } : {}),
		report,
		...(finding ? { finding } : {}),
		request: {
			id: task.id,
			...(task.web ? { web: true } : {}),
			...(task.notifyAt !== undefined ? { notifyAt: task.notifyAt } : {}),
			...(task.quote ? { quote: task.quote } : {}),
			...(task.notify ? { notify: task.notify } : {}),
			...(task.returned ? { returned: true } : {}),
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
