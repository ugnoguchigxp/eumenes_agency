import { z } from "zod";
import { tokenSet } from "./search.ts";
import type { AskDraft } from "./types.ts";

// A record is one executed investigation or completed development, never a
// candidate, a model's plan, or the agent repeating its own observation.
const experienceSchema = z.object({
	id: z.string(),
	at: z.number(),
	action: z.enum(["knowledge", "dev"]),
	initiative: z.enum(["self", "suggestion", "request", "approved", "unknown"]),
	goal: z.string(),
	outcome: z.enum([
		"advanced",
		"unchanged",
		"complete",
		"partial",
		"failed",
		"continue",
	]),
	result: z.string(),
	remaining: z.string(),
	sources: z.array(z.string()).readonly(),
	refs: z.array(z.string()).readonly(),
	interestId: z.string().optional(),
	wiki: z.object({ id: z.string(), revision: z.string() }).optional(),
	reportAskId: z.string().optional(),
	reportId: z.string().optional(), // Legacy rows only had the request ID.
});
export type Experience = z.infer<typeof experienceSchema>;
export const reflectionSchema = z.strictObject({
	hypothesis: z.string().trim().min(1).max(180).nullable(),
	experienceIds: z.array(z.string()).max(4),
	replaceId: z.string().nullable(),
});
export const experienceStateSchema = z.object({
	rows: z.array(
		experienceSchema.extend({
			reviewed: z.boolean().optional(),
			delivered: z.boolean().optional(),
		}),
	),
	insights: z.array(
		z.object({
			id: z.string(),
			hypothesis: z.string(),
			experienceIds: z.array(z.string()).min(2),
		}),
	),
});
export type ExperienceState = z.infer<typeof experienceStateSchema>;
type Row = ExperienceState["rows"][number];
const capacity = 64;

// A recent summary citing both A and B must not mask the independent
// observations A and B. Find a compatible pair first, then fill up to four.
function independent(rows: readonly Row[]) {
	const used = new Set<string>();
	const candidates: { row: Row; keys: string[] }[] = [];
	for (const row of rows) {
		if (
			row.initiative !== "self" ||
			row.action !== "knowledge" ||
			row.outcome !== "advanced" ||
			!row.sources.length
		)
			continue;
		const keys = [
			...(row.wiki ? ["wiki:" + row.wiki.id] : []),
			"goal:" + row.goal.trim().normalize("NFKC").toLowerCase(),
			...row.sources.map((s) =>
				s.startsWith("sandbox_read:") ? s : s.split("#")[0]!,
			),
		];
		if (row.reviewed) {
			for (const key of keys) used.add(key);
		} else candidates.push({ row, keys });
	}
	const free = candidates
		.reverse()
		.filter((c) => !c.keys.some((k) => used.has(k)));
	const selected: Row[] = [];
	for (const [i, c] of free.entries()) {
		if (
			!selected.length &&
			!free
				.slice(i + 1)
				.some((other) => !other.keys.some((k) => c.keys.includes(k)))
		)
			continue;
		if (c.keys.some((k) => used.has(k))) continue;
		selected.push(c.row);
		for (const key of c.keys) used.add(key);
		if (selected.length === 4) break;
	}
	return selected;
}

function matches(row: Experience, ask: AskDraft) {
	if (ask.kind !== "share" || ask.proposalId || row.outcome === "continue")
		return false;
	if (row.reportAskId) return ask.id === row.reportAskId;
	if (row.wiki)
		return (
			ask.finding?.id === row.wiki.id &&
			ask.finding.revision === row.wiki.revision
		);
	return (
		!!row.reportId && !ask.finding && ask.report?.requestId === row.reportId
	);
}

function delivery(row: Row, asks: readonly AskDraft[]) {
	if (row.delivered) return "spoken";
	const statuses = new Set(
		asks.filter((ask) => matches(row, ask)).map((a) => a.status),
	);
	for (const status of ["spoken", "sending", "draft", "dropped"] as const)
		if (statuses.has(status)) return status;
	return "unconfirmed";
}

// Only the bounded working set lives here. The canonical note, report and
// receipt stay in their original stores. No embedding or secondary LLM.
export function createExperienceBook(io: {
	read: () => ExperienceState;
	write: (state: ExperienceState) => void;
	suppressed: (id: string) => boolean;
	asks: () => readonly AskDraft[];
}) {
	let state: ExperienceState | undefined;
	const load = () => (state ??= io.read());
	const terms = new Map<string, Set<string>>();
	const valid = (row: Experience) =>
		!row.refs.some(io.suppressed) &&
		(!row.wiki || !io.suppressed(`wiki:${row.wiki.id}@${row.wiki.revision}`));
	function save(next: ExperienceState) {
		const rows = next.rows.filter(valid).slice(-capacity);
		const ids = new Set(rows.map((r) => r.id));
		const insights = next.insights
			.filter((h) => h.experienceIds.every((id) => ids.has(id)))
			.slice(-6);
		const saved = { rows, insights };
		io.write(saved);
		state = saved;
		for (const id of terms.keys()) if (!ids.has(id)) terms.delete(id);
	}

	function reviewBatch() {
		const { rows } = load();
		if (
			rows.length < 2 ||
			!rows.some(
				(r) =>
					!r.reviewed &&
					r.initiative === "self" &&
					r.outcome === "advanced" &&
					r.sources.length,
			)
		)
			return;
		const selected = independent(rows.filter(valid));
		if (selected.length < 2) return;
		const insights = load().insights.filter((h) =>
			h.experienceIds.every((id) => rows.some((r) => r.id === id && valid(r))),
		);
		return {
			through: selected[0]!.id,
			observations: selected.map(({ id, goal, result, remaining }) => ({
				id,
				goal,
				result,
				remaining,
			})),
			previous: insights
				.slice(-2)
				.map(({ id, hypothesis }) => ({ id, hypothesis })),
		};
	}

	return {
		record(input: Omit<Experience, "id">) {
			const row: Experience = {
				...input,
				id: "exp-" + crypto.randomUUID().slice(0, 12),
				goal: input.goal.slice(0, 180),
				result: input.result.slice(0, 200),
				remaining: input.remaining.slice(0, 120),
				sources: [...new Set(input.sources)].slice(0, 6),
				refs: [...new Set(input.refs)],
			};
			const current = load();
			if (valid(row)) save({ ...current, rows: [...current.rows, row] });
		},
		// Preserve delivery when the bounded draft history evicts its receipts.
		retainDeliveries(expiring: readonly AskDraft[]) {
			const delivered = expiring.filter(
				(a) => a.status === "spoken" && (a.report || a.finding),
			);
			if (!delivered.length) return;
			const current = load();
			const rows = current.rows.map((row) =>
				!row.delivered && delivered.some((a) => matches(row, a))
					? { ...row, delivered: true }
					: row,
			);
			if (rows.some((row, i) => row !== current.rows[i]))
				save({ ...current, rows });
		},
		reviewBatch,
		finishReview(
			batch: NonNullable<ReturnType<typeof reviewBatch>>,
			output: z.infer<typeof reflectionSchema> | null,
		) {
			const current = load();
			const active = reviewBatch();
			if (active?.through !== batch.through) return;
			const insights = current.insights.slice();
			if (output) {
				const ids = [...new Set(output.experienceIds)];
				const supported =
					ids.length >= 2 &&
					ids.every(
						(id) =>
							batch.observations.some((o) => o.id === id) &&
							active.observations.some((o) => o.id === id),
					);
				const prior = output.replaceId;
				const index = insights.findIndex((h) => h.id === prior);
				if (
					supported &&
					(!prior || (index >= 0 && batch.previous.some((p) => p.id === prior)))
				) {
					if (index >= 0) insights.splice(index, 1);
					if (output.hypothesis)
						insights.push({
							id: "insight-" + crypto.randomUUID().slice(0, 12),
							hypothesis: output.hypothesis,
							experienceIds: ids,
						});
				}
			}
			const ids = new Set(batch.observations.map((o) => o.id));
			save({
				rows: current.rows.map((r) =>
					ids.has(r.id) ? { ...r, reviewed: true } : r,
				),
				insights,
			});
		},
		context(query: string | undefined, forReply = false) {
			if (!query?.trim()) return;
			const { rows, insights } = load();
			if (!rows.length) return;
			const q = tokenSet(query.slice(0, 400));
			if (!q.size) return;
			const scores: { row: Row; score: number }[] = [];
			for (const row of rows) {
				let keys = terms.get(row.id);
				if (!keys) {
					keys = tokenSet(row.goal + " " + row.result + " " + row.remaining);
					terms.set(row.id, keys);
				}
				let hits = 0;
				for (const t of q) if (keys.has(t)) hits++;
				if (hits >= Math.min(2, q.size) && hits / q.size >= 0.15)
					scores.push({ row, score: hits });
			}
			if (!scores.length) return;
			scores.sort((a, b) => b.score - a.score || b.row.at - a.row.at);
			const matches: Row[] = [];
			for (const { row } of scores) {
				// A promised result must go through the versioned report selector
				// before it can appear as prior experience in an ordinary reply.
				if (
					forReply &&
					(row.reportAskId || row.reportId) &&
					delivery(row, io.asks()) !== "spoken"
				)
					continue;
				if (valid(row)) matches.push(row);
				if (matches.length === 2) break;
			}
			if (!matches.length) return;
			const asks = io.asks();
			const insight = [...insights]
				.reverse()
				.find(
					(h) =>
						h.experienceIds.some((id) =>
							matches.some((row) => row.id === id),
						) &&
						h.experienceIds.every((id) =>
							rows.some((r) => r.id === id && valid(r)),
						),
				);
			return {
				experiences: matches.map((row) => ({
					id: row.id,
					goal: row.goal,
					initiative: row.initiative,
					action: row.action,
					outcome: row.outcome,
					result: row.result,
					remaining: row.remaining,
					delivery: delivery(row, asks),
				})),
				...(insight ? { selfHypothesis: insight } : {}),
			};
		},
		forget(query: string, copied?: (value: string) => boolean) {
			const current = load();
			const matches = (id: string, content: string) =>
				id.toLowerCase() === query ||
				(copied?.(content) ?? content.toLowerCase().includes(query));
			const rows = current.rows.filter(
				(r) => !matches(r.id, [r.goal, r.result, r.remaining].join(" ")),
			);
			const insights = current.insights.filter(
				(h) => !matches(h.id, h.hypothesis),
			);
			const count =
				current.rows.length -
				rows.length +
				current.insights.length -
				insights.length;
			if (count) save({ rows, insights });
			return count;
		},
	};
}
