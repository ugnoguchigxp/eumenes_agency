import {
	existsSync,
	lstatSync,
	statSync,
	mkdirSync,
	readdirSync,
	closeSync,
	openSync,
	readSync,
	fstatSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SandboxRunResult } from "./types.ts";

const MAX_READ_BYTES = 16 * 1024;
const MAX_WRITE_BYTES = 128 * 1024;
const MAX_OUTPUT_CHARS = 8 * 1024;
// Bun must not load login files or inherit the parent's API credentials.
// Pass paths as parameters, never interpolate generated text into the profile.
const profile = `(version 1)
(deny default)
(allow process-exec (literal (param "BUN")))
(allow file-read* (literal (param "BUN")) (subpath "/System") (subpath "/usr/lib")
 (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
 (subpath "/private/var/db/timezone") (literal "/"))
(allow file-read* file-write* (subpath (param "ROOT")))
(allow sysctl-read)`;

function isolatedCommand(root: string, safe: string) {
	const bun = realpathSync(process.execPath);
	const args = [bun, "--no-env-file", safe];
	if (process.platform === "darwin")
		return [
			"/usr/bin/sandbox-exec",
			"-D",
			"ROOT=" + root,
			"-D",
			"BUN=" + bun,
			"-p",
			profile,
			...args,
		];
	if (process.platform === "linux" && existsSync("/usr/bin/bwrap"))
		return [
			"/usr/bin/bwrap",
			"--die-with-parent",
			"--unshare-all",
			"--new-session",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"--ro-bind",
			"/usr",
			"/usr",
			"--ro-bind-try",
			"/lib",
			"/lib",
			"--ro-bind-try",
			"/lib64",
			"/lib64",
			"--ro-bind",
			bun,
			bun,
			"--bind",
			root,
			root,
			"--chdir",
			root,
			...args,
		];
	throw Error("sandbox_isolation_unavailable");
}

function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// Keep draining both pipes so the child cannot stall. Retain only the prefix
// the caller can use, even when a script logs continuously until timeout.
async function capture(stream: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder();
	let prefix = "";
	let length = 0;
	for await (const bytes of stream) {
		const text = decoder.decode(bytes, { stream: true });
		length += text.length;
		if (prefix.length < MAX_OUTPUT_CHARS)
			prefix += text.slice(0, MAX_OUTPUT_CHARS - prefix.length);
	}
	const end = decoder.decode();
	length += end.length;
	prefix += end.slice(0, MAX_OUTPUT_CHARS - prefix.length);
	return length > prefix.length
		? prefix + "\n... (truncated " + (length - prefix.length) + " chars)"
		: prefix;
}

export function fileVersion(path: string) {
	const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
	return stat?.isFile()
		? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/")
		: null;
}

function safePath(realRoot: string, relPath: string): string {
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
	// Check dangling links too, including a not-yet-created write target.
	let probe = realRoot;
	for (const part of relative(realRoot, candidate).split("/")) {
		probe = join(probe, part);
		const entry = lstatSync(probe, { throwIfNoEntry: false });
		if (!entry) break;
		if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink > 1))
			throw Error("sandbox_symlink_escape");
	}
	return candidate;
}

export function sandboxFileVersion(root: string, path: string) {
	if (lstatSync(root).isSymbolicLink()) throw Error("sandbox_symlink_escape");
	return fileVersion(safePath(root, path));
}

export interface Sandbox {
	readonly dir: string;
	readonly fileReads: number;
	resolveSafePath(relPath: string): string;
	list(): string[];
	version(relPath: string): string | null;
	invalidate(): void;
	read(relPath: string, refresh?: boolean): string;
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
	if (lstatSync(sandboxDir).isSymbolicLink())
		throw Error("sandbox_symlink_escape");
	const realRoot = realpathSync(sandboxDir);

	const resolveSafePath = (relPath: string) => safePath(realRoot, relPath);

	let fileReads = 0;
	const cache = new Map<string, { version: string; text: string }>();
	const version = (relPath: string) => fileVersion(resolveSafePath(relPath));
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
		get fileReads() {
			return fileReads;
		},
		resolveSafePath,

		list() {
			const out: string[] = [];
			walk(realRoot, out);
			out.sort();
			return out.slice(0, 100);
		},

		version,
		invalidate() {
			cache.clear();
		},
		read(relPath, refresh = false) {
			const safe = resolveSafePath(relPath);
			const before = fileVersion(safe);
			if (!before) throw new Error("sandbox_not_found: " + relPath);
			const cached = cache.get(safe);
			if (!refresh && cached?.version === before) return cached.text;
			const fd = openSync(safe, "r");
			let result: string;
			try {
				fileReads++;
				const size = fstatSync(fd).size;
				const buf = Buffer.alloc(Math.min(size, MAX_READ_BYTES));
				const count = readSync(fd, buf, 0, buf.length, 0);
				const text = buf.subarray(0, count).toString("utf8");
				result =
					size > count
						? text + "\n... (truncated " + (size - count) + " bytes)"
						: text;
			} finally {
				closeSync(fd);
			}
			if (before !== version(relPath)) throw Error("source_changed");
			if (cache.size >= 16 && !cached) cache.delete(cache.keys().next().value!);
			cache.set(safe, { version: before, text: result });
			return result;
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
			cache.delete(safe);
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

			const proc = Bun.spawn(isolatedCommand(realRoot, safe), {
				cwd: realRoot,
				env: {
					HOME: realRoot,
					TMPDIR: realRoot,
					PATH: "/usr/bin:/bin",
					LANG: "en_US.UTF-8",
				},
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
				const [stdout, stderr, exitCode] = await Promise.all([
					capture(proc.stdout),
					capture(proc.stderr),
					proc.exited,
				]);
				return {
					exitCode,
					timedOut,
					aborted,
					stdout,
					stderr,
					durationMs: Math.round(performance.now() - start),
				};
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
			}
		},
	};
}
