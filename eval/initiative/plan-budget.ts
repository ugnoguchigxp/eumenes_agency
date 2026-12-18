import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** This allocation belongs to one evaluation, including aliases, restarts and diagnostics. */
export const allocations = Object.freeze({
	A: 12,
	BC: 24,
	D: 16,
	E: 12,
	F: 12,
	G: 14,
	W: 0,
	reserve: 10,
});
export const MAX_TRIALS = 100;
export type Allocation = keyof typeof allocations;
export type Slot = {
	group: Allocation;
	scene: string;
	arm: string;
	step: number;
	inputVersion: string;
};
export type Result =
	| "observed"
	| "withheld"
	| "no_proposal"
	| "invalid"
	| "failed"
	| "timeout"
	| "violation";
export type Trial = Slot & {
	n: number;
	started: number;
	finished: number | null;
	result: Result | null;
};
const location = join(
	userInfo().homedir,
	".local",
	"state",
	"eumenes",
	"initiative-20261218",
);
const schema = `
 CREATE TABLE run(id INTEGER PRIMARY KEY CHECK(id=1), manifest TEXT NOT NULL,closed TEXT,runner INTEGER);
 CREATE TABLE trial(
 n INTEGER PRIMARY KEY CHECK(n BETWEEN 1 AND 100),allocation TEXT NOT NULL,scene TEXT NOT NULL,arm TEXT NOT NULL,step INTEGER NOT NULL,
 input_version TEXT NOT NULL,started INTEGER NOT NULL,finished INTEGER,result TEXT,UNIQUE(allocation,scene,arm,step));
 CREATE TRIGGER immutable_start BEFORE UPDATE OF n,allocation,scene,arm,step,input_version,started ON trial BEGIN SELECT RAISE(ABORT,'immutable_trial'); END;
 CREATE TRIGGER immutable_finish BEFORE UPDATE ON trial WHEN OLD.finished IS NOT NULL BEGIN SELECT RAISE(ABORT,'trial_finished'); END;
 CREATE TRIGGER keep_trial BEFORE DELETE ON trial BEGIN SELECT RAISE(ABORT,'immutable_trial'); END;
 CREATE TRIGGER closed_run BEFORE INSERT ON trial WHEN (SELECT closed FROM run WHERE id=1) IS NOT NULL BEGIN SELECT RAISE(ABORT,'evaluation_closed'); END;
 CREATE TRIGGER immutable_run BEFORE UPDATE OF closed ON run WHEN OLD.closed IS NOT NULL BEGIN SELECT RAISE(ABORT,'evaluation_closed'); END;
`;
const validSlot = z.strictObject({
	group: z.enum(["A", "BC", "D", "E", "F", "G", "W", "reserve"]),
	scene: z.string().min(1),
	arm: z.string().min(1),
	step: z.int().positive(),
	inputVersion: z.hash("sha256"),
});
const slotId = ({ group, scene, arm, step }: Slot) =>
	JSON.stringify([group, scene, arm, step]);
const active = (pid: number) => {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== "ESRCH";
	}
};
function init(db: Database, digest: string) {
	db.transaction(() => {
		db.exec(schema);
		db.query("INSERT INTO run VALUES(1,?,NULL,NULL)").run(digest);
	}).immediate();
}

export function openPlanBudget(manifest: string, prepare = false) {
	z.hash("sha256").parse(manifest);
	const path = join(location, "budget.sqlite3");
	// The directory is also the creation marker. Never recreate a missing/corrupt
	// database in a directory that already existed, even for a new manifest.
	let create = false;
	if (prepare && !existsSync(location)) {
		mkdirSync(join(location, ".."), { recursive: true, mode: 0o700 });
		mkdirSync(location, { mode: 0o700 });
		create = true;
	}
	const db = new Database(path, { readwrite: true, create, strict: true });
	try {
		db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
		if (create) {
			chmodSync(path, 0o600);
			init(db, manifest);
		}
		return budget(db, manifest);
	} catch (error) {
		db.close();
		throw error;
	}
}

/** Pure store seam for SQLite regression tests. The command never accepts a database path. */
export function fixtureBudget(db: Database, digest: string) {
	init(db, digest);
	return budget(db, digest);
}
function budget(db: Database, digest: string) {
	const status = () => {
		const state = db
			.query<
				{ manifest: string; closed: string | null; runner: number | null },
				[]
			>("SELECT manifest,closed,runner FROM run WHERE id=1")
			.get();
		if (!state || state.manifest !== digest)
			throw Error("evaluation_manifest_mismatch");
		const rows = db
			.query<Trial, []>(
				`SELECT n,allocation AS "group",scene,arm,step,input_version AS inputVersion,started,finished,result FROM trial ORDER BY n`,
			)
			.all();
		if (
			rows.length > MAX_TRIALS ||
			rows.some(
				(r, i) => r.n !== i + 1 || !(r.group in allocations) || !r.inputVersion,
			)
		)
			throw Error("evaluation_ledger_invalid");
		return {
			...state,
			rows,
			consumed: rows.length,
			remaining: MAX_TRIALS - rows.length,
		};
	};
	if (
		db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()
			?.integrity_check !== "ok"
	)
		throw Error("evaluation_ledger_invalid");
	status();
	let holds = false;
	let allowed = new Set<string>();
	function locked() {
		const state = status();
		if (state.closed || !holds || state.runner !== process.pid)
			throw Error("evaluation_not_active");
		return state;
	}
	function checkRoom(rows: Trial[], slots: Slot[], limit: number) {
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > MAX_TRIALS ||
			rows.length + slots.length > limit
		)
			throw Error("trial_limit");
		const ids = new Set(rows.map(slotId));
		for (const slot of slots) {
			validSlot.parse(slot);
			if (ids.has(slotId(slot))) throw Error("duplicate_trial");
			ids.add(slotId(slot));
		}
		for (const [group, cap] of Object.entries(allocations))
			if (
				rows.filter((r) => r.group === group).length +
					slots.filter((s) => s.group === group).length >
				cap
			)
				throw Error("allocation_limit");
	}
	function owner() {
		db.transaction(() => {
			const state = status();
			if (state.closed || state.consumed >= MAX_TRIALS)
				throw Error("evaluation_closed");
			if (state.runner !== null && active(state.runner))
				throw Error("evaluation_busy");
			if (state.rows.some((row) => row.result === null))
				throw Error("unresolved_trial");
			db.query("UPDATE run SET runner=? WHERE id=1").run(process.pid);
		}).immediate();
		holds = true;
	}
	// Only the unique runner may start anything. Preflight all arms of the
	// comparison before beginning the first. Unstarted arms cost nothing.
	function group(slots: Slot[], limit: number, diagnosis?: string) {
		if (!slots.length || allowed.size) throw Error("comparison_pending");
		if (slots.some((s) => s.group === "reserve") && !diagnosis?.trim())
			throw Error("diagnosis_required");
		db.transaction(() => {
			const state = locked();
			checkRoom(state.rows, slots, limit);
		}).immediate();
		allowed = new Set(slots.map((s) => JSON.stringify(s)));
	}
	function begin(slot: Slot) {
		const token = JSON.stringify(slot);
		if (!allowed.has(token)) throw Error("not_reserved");
		const n = db
			.transaction(() => {
				const state = locked();
				if (state.rows.some((r) => !r.result || r.result === "violation"))
					throw Error("stop_required");
				checkRoom(state.rows, [slot], MAX_TRIALS);
				const number = state.consumed + 1;
				db.query("INSERT INTO trial VALUES(?,?,?,?,?,?,?,NULL,NULL)").run(
					number,
					slot.group,
					slot.scene,
					slot.arm,
					slot.step,
					slot.inputVersion,
					Date.now(),
				);
				return number;
			})
			.immediate();
		allowed.delete(token);
		return n;
	}
	// The first HTTP inference is authorized only while this runner still
	// owns the unfinished start. A crash never reissues the in-memory permit.
	const issued = new Set<number>();
	function authorize(n: number) {
		const state = locked();
		const row = state.rows.at(-1);
		if (!row || row.n !== n || row.finished !== null || issued.has(n))
			throw Error("evaluation_step_consumed");
		issued.add(n);
	}
	function finish(n: number, result: Result) {
		db.transaction(() => {
			const state = locked();
			if (
				!db
					.query(
						"UPDATE trial SET finished=?,result=? WHERE n=? AND finished IS NULL",
					)
					.run(Date.now(), result, n).changes
			)
				throw Error("trial_unavailable");
			if (result === "violation" || state.consumed === MAX_TRIALS)
				db.query("UPDATE run SET closed=?,runner=NULL WHERE id=1").run(
					result === "violation" ? "safety" : "limit",
				);
		}).immediate();
	}
	function stop(
		reason: "complete" | "user" | "safety" | "unavailable" | "limit",
	) {
		db.transaction(() => {
			const state = status();
			if (state.closed) return;
			if (
				state.runner !== null &&
				(!holds || state.runner !== process.pid) &&
				active(state.runner)
			)
				throw Error("evaluation_busy");
			db.query("UPDATE run SET closed=?,runner=NULL WHERE id=1").run(reason);
		}).immediate();
		holds = false;
		allowed.clear();
	}
	return {
		status,
		owner,
		group,
		begin,
		authorize,
		finish,
		stop,
		close: () => {
			db.close();
		},
	};
}

export function hasPlanBudget() {
	return existsSync(location);
}
