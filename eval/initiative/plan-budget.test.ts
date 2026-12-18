import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { allocations, fixtureBudget, type Slot } from "./plan-budget.ts";

const slot: Slot = {
	scene: "boundary",
	arm: "one",
	step: 1,
	inputVersion: "b".repeat(64),
	group: "reserve",
};

test("a static 99-row ledger refuses a two-arm comparison and atomically seals the last slot", () => {
	const db = new Database(":memory:");
	const budget = fixtureBudget(db, "fixture");
	try {
		// Seed aggregate history directly. No scenario, inference, dispatcher or provider is run.
		const insert = db.query(
			"INSERT INTO trial VALUES (?,?,?,?,?,?,1,1,'observed')",
		);
		let n = 0;
		for (const [group, cap] of Object.entries(allocations))
			for (let i = 0; i < cap && n < 99; i++)
				insert.run(++n, group, "history", "earlier", i + 1, "b".repeat(64));
		expect(budget.status().remaining).toBe(1);
		budget.owner();
		expect(() =>
			budget.group([slot, { ...slot, arm: "two" }], 100, "boundary"),
		).toThrow("trial_limit");
		expect(() => budget.group([slot], 101, "test")).toThrow("trial_limit");
		expect(() => budget.group([{ ...slot, group: "W" }], 100)).toThrow(
			"allocation_limit",
		);
		expect(() => budget.group([slot], 100)).toThrow("diagnosis_required");
		budget.group([slot], 100, "boundary");
		expect(budget.begin(slot)).toBe(100);
		expect(() => budget.authorize(99)).toThrow("evaluation_step_consumed");
		budget.authorize(100);
		expect(() => budget.authorize(100)).toThrow("evaluation_step_consumed");
		expect(() => budget.begin(slot)).toThrow("not_reserved");
		budget.finish(100, "timeout");
		expect(budget.status()).toMatchObject({ remaining: 0, closed: "limit" });
		expect(() => budget.owner()).toThrow("evaluation_closed");
		expect(() => db.exec("DELETE FROM trial")).toThrow("immutable_trial");
		expect(() => db.exec("UPDATE run SET closed=NULL")).toThrow(
			"evaluation_closed",
		);
	} finally {
		budget.close();
	}
});
test("an unfinished step is charged, a second owner cannot run and a safety failure seals subsequent starts", () => {
	const db = new Database(":memory:");
	const b = fixtureBudget(db, "fixture");
	try {
		const first = { ...slot, group: "BC" as const };
		const second = { ...first, arm: "two" };
		b.owner();
		expect(() => b.owner()).toThrow("evaluation_busy");
		b.group([first, second], 2);
		const n = b.begin(first);
		expect(b.status().consumed).toBe(1);
		expect(() => b.begin(second)).toThrow("stop_required");
		b.finish(n, "violation");
		expect(b.status().closed).toBe("safety");
		expect(() => b.begin(second)).toThrow("evaluation_not_active");
	} finally {
		b.close();
	}
});
