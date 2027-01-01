import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SandboxRunResult } from "./types.ts";

const MAX_READ_BYTES = 16 * 1024;
const MAX_WRITE_BYTES = 128 * 1024;
const MAX_OUTPUT_CHARS = 8 * 1024;
const ALLOWED_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "TZ"] as const;

function scrubbedEnv(
	source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ALLOWED_ENV_KEYS) {
		const value = source[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n... (truncated ${text.length - maxChars} chars)`;
}

export interface Sandbox {
	readonly dir: string;
	resolveSafePath(relPath: string): string;
	list(): string[];
	read(relPath: string): string;
	write(
		relPath: string,
		content: string,
	): { readonly path: string; readonly bytes: number };
	run(
		relPath: string,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<SandboxRunResult>;
}

/**
 * Isolated hands-on workspace for Drive and Executive.
 * - Rejects path traversal and symlink escapes outside `sandboxDir`.
 * - Runs `.ts` / `.js` scripts with a scrubbed environment (no API keys).
 */
export function createSandbox(sandboxDir: string): Sandbox {
	mkdirSync(sandboxDir, { recursive: true });
	const realRoot = realpathSync(sandboxDir);

	const resolveSafePath = (relPath: string): string => {
		const trimmed = relPath.trim();
		if (!trimmed || trimmed.includes("\0")) {
			throw new Error("sandbox_invalid_path");
		}
		if (isAbsolute(trimmed)) {
			throw new Error("sandbox_path_escape");
		}
		const candidate = resolve(realRoot, trimmed);
		if (!isInside(realRoot, candidate)) {
			throw new Error("sandbox_path_escape");
		}
		// Walk up to the deepest existing ancestor to resolve symlinks safely.
		let probe = candidate;
		while (!existsSync(probe)) {
			const parent = dirname(probe);
			if (parent === probe) break;
			probe = parent;
		}
		if (existsSync(probe)) {
			const realProbe = realpathSync(probe);
			if (!isInside(realRoot, realProbe)) {
				throw new Error("sandbox_symlink_escape");
			}
		}
		return candidate;
	};

	const walk = (dir: string, out: string[]) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) walk(full, out);
			else out.push(relative(realRoot, full));
		}
	};

	return {
		dir: realRoot,
		resolveSafePath,

		list() {
			const out: string[] = [];
			walk(realRoot, out);
			out.sort();
			return out.slice(0, 100);
		},

		read(relPath) {
			const safe = resolveSafePath(relPath);
			if (!existsSync(safe)) throw new Error(`sandbox_not_found: ${relPath}`);
			const buf = readFileSync(safe);
			const text = buf.subarray(0, MAX_READ_BYTES).toString("utf8");
			return buf.byteLength > MAX_READ_BYTES
				? `${text}\n... (truncated ${buf.byteLength - MAX_READ_BYTES} bytes)`
				: text;
		},

		write(relPath, content) {
			const bytes = Buffer.byteLength(content, "utf8");
			if (bytes > MAX_WRITE_BYTES) {
				throw new Error(
					`sandbox_write_too_large: ${bytes} > ${MAX_WRITE_BYTES}`,
				);
			}
			const safe = resolveSafePath(relPath);
			mkdirSync(dirname(safe), { recursive: true });
			writeFileSync(safe, content, "utf8");
			return { path: relative(realRoot, safe), bytes };
		},

		async run(relPath, signal, timeoutMs = 15_000) {
			const safe = resolveSafePath(relPath);
			if (!existsSync(safe)) throw new Error(`sandbox_not_found: ${relPath}`);
			if (!safe.endsWith(".ts") && !safe.endsWith(".js")) {
				throw new Error("sandbox_only_ts_or_js");
			}
			const start = performance.now();
			if (signal.aborted) {
				return {
					exitCode: null,
					timedOut: false,
					aborted: true,
					stdout: "",
					stderr: "",
					durationMs: 0,
				};
			}

			const proc = Bun.spawn([process.execPath, "run", safe], {
				cwd: realRoot,
				env: scrubbedEnv(),
				stdout: "pipe",
				stderr: "pipe",
			});

			let timedOut = false;
			let aborted = false;
			const killProc = () => {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Already exited.
				}
			};
			const onAbort = () => {
				aborted = true;
				killProc();
			};
			signal.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				timedOut = true;
				killProc();
			}, timeoutMs);

			try {
				const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				return {
					exitCode,
					timedOut,
					aborted,
					stdout: truncateText(stdoutRaw, MAX_OUTPUT_CHARS),
					stderr: truncateText(stderrRaw, MAX_OUTPUT_CHARS),
					durationMs: Math.round(performance.now() - start),
				};
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
			}
		},
	};
}
