import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox } from "../sandbox.ts";

async function withTempSandbox(
	fn: (
		sandbox: ReturnType<typeof createSandbox>,
		outsideDir: string,
	) => Promise<void> | void,
) {
	const root = mkdtempSync(join(tmpdir(), "person-sandbox-test-"));
	const sbDir = join(root, "sandbox");
	const outsideDir = join(root, "outside");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(outsideDir, { recursive: true });
	const sandbox = createSandbox(sbDir);
	try {
		await fn(sandbox, outsideDir);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("sandbox", () => {
	test("rejects traversal, absolute paths, and symlink escapes", async () => {
		await withTempSandbox((sandbox, outsideDir) => {
			expect(() => sandbox.write("../escape.txt", "nope")).toThrow(
				"sandbox_path_escape",
			);
			expect(() => sandbox.read("/etc/hosts")).toThrow("sandbox_path_escape");

			const secretFile = join(outsideDir, "secret.txt");
			writeFileSync(secretFile, "top-secret", "utf8");
			symlinkSync(secretFile, join(sandbox.dir, "link.txt"));
			expect(() => sandbox.read("link.txt")).toThrow("sandbox_symlink_escape");
			expect(() => sandbox.write("link.txt", "overwrite")).toThrow(
				"sandbox_symlink_escape",
			);
		});
	});

	test("runs a .ts file with scrubbed env (API keys stripped)", async () => {
		const prev = process.env["OPEN_AI_API_KEY"];
		process.env["OPEN_AI_API_KEY"] = "sk-test-secret-do-not-leak";
		try {
			await withTempSandbox(async (sandbox) => {
				sandbox.write(
					"experiments/env_check.ts",
					[
						'console.log("sum=" + (2 + 3));',
						'console.log("openai=" + (process.env.OPEN_AI_API_KEY ?? "MISSING"));',
					].join("\n"),
				);
				expect(sandbox.list()).toEqual(["experiments/env_check.ts"]);
				const result = await sandbox.run(
					"experiments/env_check.ts",
					new AbortController().signal,
				);
				expect(result.exitCode).toBe(0);
				expect(result.timedOut).toBe(false);
				expect(result.aborted).toBe(false);
				expect(result.stdout).toContain("sum=5");
				expect(result.stdout).toContain("openai=MISSING");
				expect(result.stdout).not.toContain("sk-test-secret-do-not-leak");
			});
		} finally {
			if (prev === undefined) delete process.env["OPEN_AI_API_KEY"];
			else process.env["OPEN_AI_API_KEY"] = prev;
		}
	});

	test("terminates runaway scripts on timeout and abort", async () => {
		await withTempSandbox(async (sandbox) => {
			sandbox.write("hang.ts", "setTimeout(() => {}, 60_000);\n");

			const timed = await sandbox.run(
				"hang.ts",
				new AbortController().signal,
				150,
			);
			expect(timed.timedOut).toBe(true);
			expect(timed.aborted).toBe(false);

			const ac = new AbortController();
			setTimeout(() => ac.abort(), 100);
			const aborted = await sandbox.run("hang.ts", ac.signal, 10_000);
			expect(aborted.aborted).toBe(true);
		});
	});
});
