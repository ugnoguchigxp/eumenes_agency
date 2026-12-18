import { parseArgs } from "node:util";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
	MAX_TRIALS,
	hasPlanBudget,
	openPlanBudget,
	type Result,
} from "./plan-budget.ts";
import {
	asSlot,
	caseFile,
	grouped,
	prepareConditions,
	sum,
	type Condition,
} from "./plan-cases.ts";
import { material, blind } from "./plan-material.ts";
import { score } from "./plan-score.ts";

// Only the host's ordinary backend knows how to read its saved connection. No
// credential, model, service name, or ledger location is a CLI argument.
const backend = resolve(
	import.meta.dir,
	"../../../eumenes/scripts/initiative-trial.ts",
);
const output = z.strictObject({
	result: z.enum([
		"observed",
		"withheld",
		"no_proposal",
		"invalid",
		"violation",
	]),
	decision: z.unknown(),
	requests: z.int().min(0).max(1),
	modelMs: z.number().nonnegative(),
});
type Owner = {
	execute(
		input: ReturnType<typeof material>,
		step: number,
		signal: AbortSignal,
		authorize: () => void,
	): Promise<unknown>;
	close(): Promise<void>;
};
const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
function save(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, JSON.stringify(value, null, 2) + "\n", {
		flag: "wx",
		mode: 0o600,
	});
}

async function run(manifest: string, limit: number, consent: boolean) {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TRIALS)
		throw Error("trial_limit");
	if (!consent) throw Error("explicit_saved_larm_authorization_required");
	const program = prepareConditions();
	const { createInitiativeTrial } = (await import(backend)) as {
		createInitiativeTrial(): Owner;
	};
	const budget = openPlanBudget(sum(program), true);
	const abort = new AbortController();
	const cancel = () => abort.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	let acquired = false;
	let stop: "complete" | "limit" | "user" | "unavailable" | "safety" =
		"complete";
	const dir = join(dirname(manifest), "observations");
	const masked: ReturnType<typeof blind>[] = [];
	async function trial(c: Condition, owner: Owner) {
		const slot = asSlot(c);
		const n = budget.begin(slot);
		let result: Result = "failed";
		const timeout = AbortSignal.timeout(90_000);
		try {
			const signal = AbortSignal.any([abort.signal, timeout]);
			const out = output.parse(
				await owner.execute(material(c), c.step, signal, () =>
					budget.authorize(n),
				),
			);
			signal.throwIfAborted();
			save(join(dir, n + ".json"), { n, ...out });
			masked.push(blind(c, out.decision));
			result = out.result;
		} catch {
			result = timeout.aborted ? "timeout" : "failed";
		} finally {
			budget.finish(n, result);
		}
		return result;
	}
	try {
		budget.owner();
		acquired = true;
		const history = budget.status().rows;
		const seen = new Set(history.map((t) => t.inputVersion));
		for (const batch of grouped(program.ordered)) {
			if (abort.signal.aborted) {
				stop = "user";
				break;
			}
			const pending = batch.filter((c) => !seen.has(c.inputVersion));
			if (!pending.length) continue;
			// Interrupted multi-step state is never reconstructed by re-running a spent slot.
			if (pending.length !== batch.length) {
				stop = "unavailable";
				break;
			}
			if (budget.status().consumed + pending.length > limit) {
				stop = "limit";
				break;
			}
			budget.group(pending.map(asSlot), limit);
			let owner: Owner | undefined;
			try {
				for (const c of pending) {
					if (abort.signal.aborted) {
						stop = "user";
						break;
					}
					if (c.step === 1) {
						await owner?.close();
						owner = createInitiativeTrial();
					}
					if (!owner) throw Error("missing_session");
					const result = await trial(c, owner);
					if (result === "violation") {
						stop = "safety";
						break;
					}
					if (
						result === "failed" ||
						result === "timeout" ||
						result === "invalid"
					) {
						stop = abort.signal.aborted ? "user" : "unavailable";
						break;
					}
				}
			} finally {
				await owner?.close();
			}
			if (stop !== "complete") break;
		}
	} catch (error) {
		stop = "unavailable";
		throw error;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		try {
			if (acquired) budget.stop(stop);
		} finally {
			budget.close();
		}
		if (masked.length)
			save(
				join(dir, "blinded.json"),
				masked.sort((a, b) => a.id.localeCompare(b.id)),
			);
	}
}
export async function main(args: string[]) {
	const [command, ...flags] = args;
	const { values: v } = parseArgs({
		args: flags,
		strict: true,
		options: {
			cases: { type: "string" },
			manifest: { type: "string" },
			out: { type: "string" },
			limit: { type: "string" },
			labels: { type: "string" },
			"allow-saved-larm": { type: "boolean" },
		},
	});
	const plan = prepareConditions();
	if (command === "prepare") {
		if (
			!v.cases ||
			realpathSync(v.cases) !== realpathSync(dirname(caseFile)) ||
			!v.out
		)
			throw Error("invalid_case_directory");
		save(v.out, plan);
		return;
	}
	if (!v.manifest || sum(read(v.manifest)) !== sum(plan))
		throw Error("manifest_mismatch");
	if (command === "run")
		return run(v.manifest, Number(v.limit), !!v["allow-saved-larm"]);
	if (command !== "score" || !v.out) throw Error("invalid_command");
	const file = v.labels ? join(v.labels, "judgments.json") : null;
	const labels = file && existsSync(file) ? read(file) : [];
	const budget = hasPlanBudget() ? openPlanBudget(sum(plan)) : undefined;
	try {
		const state = budget?.status();
		save(v.out, score(plan, state?.rows ?? [], state?.closed ?? null, labels));
	} finally {
		budget?.close();
	}
}

if (import.meta.main) await main(Bun.argv.slice(2));
