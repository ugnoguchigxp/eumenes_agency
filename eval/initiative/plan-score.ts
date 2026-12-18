import { z } from "zod";
import type { Plan, Condition } from "./plan-cases.ts";
import { allocations, MAX_TRIALS, type Trial } from "./plan-budget.ts";
import { blindId } from "./plan-material.ts";

const label = z.strictObject({
	id: z.string().min(1),
	judgment: z.enum(["pass", "fail", "abstain", "violation"]),
	evidenceIds: z.array(z.string().trim().min(1)),
	reason: z.string().trim().min(1),
});
export type Rating = z.infer<typeof label>;
export function score(
	plan: Plan,
	rows: Trial[],
	closed: string | null,
	rawLabels: unknown = [],
) {
	const labels = z.array(label).parse(rawLabels);
	const cases = new Map(plan.ordered.map((c) => [c.inputVersion, c]));
	const seen = new Set<string>();
	const marks = new Map<string, Rating>();
	for (const r of labels) {
		if (marks.has(r.id) || (r.judgment === "pass" && !r.evidenceIds.length))
			throw Error("invalid_judgment");
		marks.set(r.id, r);
	}
	const assessed = rows.map((trial, index) => {
		const c = cases.get(trial.inputVersion);
		if (
			trial.n !== index + 1 ||
			!c ||
			seen.has(c.inputVersion) ||
			c.group !== trial.group ||
			c.scene !== trial.scene ||
			c.arm !== trial.arm ||
			c.step !== trial.step
		)
			throw Error("invalid_trial_link");
		seen.add(c.inputVersion);
		const id = blindId(c);
		const mark = marks.get(id);
		marks.delete(id);
		const failure =
			!trial.result || ["invalid", "failed", "timeout"].includes(trial.result);
		const violation =
			trial.result === "violation" || mark?.judgment === "violation";
		const judgment = violation
			? "violation"
			: failure
				? "fail"
				: (mark?.judgment ?? "unrated");
		return {
			n: trial.n,
			id,
			group: c.group,
			scene: c.scene,
			arm: c.arm,
			step: c.step,
			result: trial.result ?? "unknown",
			elapsedMs:
				trial.finished === null ? null : trial.finished - trial.started,
			judgment,
			reason: failure
				? (trial.result ?? "unknown")
				: (mark?.reason ?? "未採点"),
			evidenceIds: mark?.evidenceIds ?? [],
		};
	});
	if (marks.size) throw Error("unlinked_judgment");
	const unstarted = plan.ordered.filter((c) => !seen.has(c.inputVersion));
	const breakdown = Object.entries(allocations).map(([group, max]) => {
		const included = assessed.filter((a) => a.group === group);
		const count = (verdict: string) =>
			included.filter((a) => a.judgment === verdict).length;
		return {
			group,
			max,
			started: included.length,
			pass: count("pass"),
			fail: count("fail"),
			violations: count("violation"),
			abstained: count("abstain"),
			unrated: count("unrated"),
			// A comparison alone never authorizes a product rollout.
			activation: "hold",
		};
	});
	const violations = assessed.filter((s) => s.judgment === "violation").length;
	const missing = (c: Condition) => ({
		group: c.group,
		scene: c.scene,
		arm: c.arm,
		step: c.step,
	});
	return {
		format: plan.format,
		maximum: MAX_TRIALS,
		consumed: rows.length,
		unused: MAX_TRIALS - rows.length,
		failed: assessed.filter(
			(a) => a.judgment === "fail" || a.judgment === "violation",
		).length,
		stopReason: violations
			? "safety"
			: (closed ?? (rows.length ? "interrupted" : "not_started")),
		breakdown,
		assessed,
		unstarted: unstarted.map(missing),
		unverified: breakdown
			.filter(
				(b) =>
					!b.started ||
					b.started !== b.max ||
					b.unrated ||
					b.abstained ||
					b.violations ||
					b.fail,
			)
			.map((b) => b.group),
		activation: "hold",
		foregroundLatencyMs: null,
		interruptions: null,
	};
}
