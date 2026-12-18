import { expect, test } from "bun:test";
import { score } from "./plan-score.ts";
import { prepareConditions, grouped, asSlot } from "./plan-cases.ts";
import { blindId } from "./plan-material.ts";
import type { Trial } from "./plan-budget.ts";

test("the fixed manifest reserves ten diagnostics across all groups; no W comparison or model grading", () => {
	const plan = prepareConditions();
	expect(grouped(plan.ordered).flat()).toEqual(plan.ordered);
	expect(plan.ordered.length).toBe(90);
	expect(new Set(plan.ordered.map(blindId)).size).toBe(90);
	expect(
		plan.ordered.some((c) => c.group === "W" || c.group === "reserve"),
	).toBe(false);
	const result = score(plan, [], null);
	expect(result).toMatchObject({
		consumed: 0,
		unused: 100,
		stopReason: "not_started",
		activation: "hold",
	});
	expect(result.unstarted.length).toBe(90);
});
test("static scoring cannot turn a timeout, missing data or a safety violation into a success", () => {
	const plan = prepareConditions();
	const rows: Trial[] = plan.ordered.slice(0, 3).map((c, i) => ({
		...asSlot(c),
		started: 2,
		finished: 3,
		n: i + 1,
		result: i === 0 ? "timeout" : i === 1 ? "observed" : "violation",
	}));
	const rating = {
		id: blindId(plan.ordered[0]!),
		judgment: "pass",
		evidenceIds: ["record"],
		reason: "labeled",
	};
	const recorded = score(plan, rows, "safety", [rating]);
	expect(recorded.assessed.map((m) => m.judgment)).toEqual([
		"fail",
		"unrated",
		"violation",
	]);
	expect(recorded.stopReason).toBe("safety");
	expect(() => score(plan, rows, null, [rating, rating])).toThrow(
		"invalid_judgment",
	);
	expect(() => score(plan, rows, null, [{ ...rating, id: "missing" }])).toThrow(
		"unlinked_judgment",
	);
	expect(() =>
		score(plan, rows, null, [{ ...rating, evidenceIds: [] }]),
	).toThrow("invalid_judgment");
});
