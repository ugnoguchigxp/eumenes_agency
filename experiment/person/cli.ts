/**
 * Interactive CLI for the `person` experiment:
 *   bun run person [options]
 *
 * Lower layer (Drive / inner Neuro-sama) explores continuously without asking
 * permission; upper layer (Executive / outer JARVIS) preempts for user turns,
 * enforces epistemic origins, and edits/gates proactive speech.
 */
import { createInterface, emitKeypressEvents } from "node:readline";
import { resolve } from "node:path";
import { printAbove } from "../../standalone/chat-loop.ts";
import { createLunaClient } from "./luna.ts";
import { createPersonRuntime } from "./runtime.ts";
import { createSandbox } from "./sandbox.ts";
import { createPersonStore, resetPersonData } from "./store.ts";
import {
	defaultPersonConfig,
	type DriveEvent,
	type PersonConfig,
} from "./types.ts";
import { DEFAULT_FEEDS } from "./web.ts";

const DEFAULT_DATA_DIR = resolve(import.meta.dir, "../../data/person");
const DEFAULT_SEEDS: readonly {
	readonly topic: string;
	readonly why: string;
}[] = [
	{
		topic: "自律AIエージェントの記憶と好奇心の設計",
		why: "自分自身がどうすれば空回りせず面白い発見を続けられるか探りたい",
	},
	{
		topic: "日常を少し面白くする小さなソフトウェア実験",
		why: "サンドボックスで小さく試して実際に動くものを作ってみたい",
	},
];

interface CliOptions {
	readonly help: boolean;
	readonly fresh: boolean;
	readonly noDefaultFeeds: boolean;
	readonly interests: readonly string[];
	readonly feeds: readonly string[];
	readonly autonomousOnlyMin: number | null;
	readonly config: PersonConfig;
}

const HELP_TEXT = `Usage: bun run person [options]

Options:
  --interest "<topic>"      初期の興味の種を追加（複数指定可）
  --feed "<url>"            監視する RSS/Atom/JSON フィードを追加（複数指定可）
  --no-default-feeds        既定の公開ニュースフィードを追加しない
  --data-dir <path>         保存先（既定: data/person）
  --fresh                   起動前に保存データを初期化する
  --max-usd <num>           安全装置の上限USD（既定: 100, 0で無制限）
  --speak-interval <sec>    自発発話の最短間隔秒（既定: 25）
  --step-delay <ms>         Driveステップ間の待ちms（既定: 8000）
  --model <name>            使用モデル（既定: gpt-6-luna）
  --quiet-drive             Driveの途中経過表示を隠す
  --autonomous-only <min>   対話せず自律実行を N 分間だけ回して終了する
  --help                    このヘルプを表示

Commands:
  /status                   状態・費用・Drive状況
  /interests                興味ツリーを表示
  /seed <topic>             興味の種を追加
  /wiki [query]             Wiki一覧または検索
  /read <id>                Wikiノート本文を表示
  /memory [user|self|query] 記憶一覧（user/self別）または検索
  /unknowns                 ユーザー空白・知識の未知（open/pursue/判断履歴）を表示
  /asks                     [ask] が事前作成した質問・提案・共有案を表示
  /sandbox                  サンドボックス内ファイル一覧
  /proposals                開発提案の一覧を表示
  /approve <id>             開発提案を承認して Drive に実行を許可
  /reject <id> [reason]     開発提案を見送り・却下
  /feeds                    フィードと新着項目を表示
  /feed add <url>           フィードを追加
  /drive                    Driveの直近行動を表示
  /quiet [min]              自発発話を N 分控える（既定30, 0で解除）
  /pause / /resume          Driveを一時停止・再開
  /forget <query>           一致する記憶を忘却
  /help / /quit
`;

function parseArgs(argv: readonly string[]): CliOptions {
	let dataDir = DEFAULT_DATA_DIR;
	let help = false;
	let fresh = false;
	let noDefaultFeeds = false;
	let maxUsd: number | undefined;
	let speakIntervalSec: number | undefined;
	let stepDelayMs: number | undefined;
	let model: string | undefined;
	let quietDrive = false;
	let autonomousOnlyMin: number | null = null;
	const interests: string[] = [];
	const feeds: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => {
			const v = argv[++i];
			if (v === undefined || v.startsWith("--")) {
				throw new Error(`Missing value for ${arg}`);
			}
			return v;
		};
		if (arg === "--help" || arg === "-h") help = true;
		else if (arg === "--fresh") fresh = true;
		else if (arg === "--no-default-feeds") noDefaultFeeds = true;
		else if (arg === "--quiet-drive") quietDrive = true;
		else if (arg === "--interest") interests.push(value());
		else if (arg === "--feed") feeds.push(value());
		else if (arg === "--data-dir") dataDir = resolve(value());
		else if (arg === "--model") model = value();
		else if (arg === "--max-usd") {
			const n = Number(value());
			if (!Number.isFinite(n) || n < 0) throw new Error("invalid --max-usd");
			maxUsd = n;
		} else if (arg === "--speak-interval") {
			const n = Number(value());
			if (!Number.isFinite(n) || n < 0) {
				throw new Error("invalid --speak-interval");
			}
			speakIntervalSec = n;
		} else if (arg === "--step-delay") {
			const n = Number(value());
			if (!Number.isFinite(n) || n < 0) throw new Error("invalid --step-delay");
			stepDelayMs = n;
		} else if (arg === "--autonomous-only") {
			const n = Number(value());
			if (!Number.isFinite(n) || n <= 0) {
				throw new Error("invalid --autonomous-only");
			}
			autonomousOnlyMin = n;
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}

	const base = defaultPersonConfig(dataDir);
	return {
		help,
		fresh,
		noDefaultFeeds,
		interests,
		feeds,
		autonomousOnlyMin,
		config: {
			...base,
			...(maxUsd !== undefined ? { maxUsd } : {}),
			...(speakIntervalSec !== undefined ? { speakIntervalSec } : {}),
			...(stepDelayMs !== undefined ? { stepDelayMs } : {}),
			...(model !== undefined ? { model } : {}),
			quietDrive,
		},
	};
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

function clean(s: string): string {
	let out = "";
	for (const ch of s) {
		const code = ch.codePointAt(0) ?? 0;
		if (
			code === 9 ||
			code === 10 ||
			(code >= 32 && code !== 127 && code !== 0x9b)
		) {
			out += ch;
		}
	}
	return out;
}

function localTime(ms: number): string {
	return new Date(ms).toLocaleString("ja-JP", {
		timeZone: "Asia/Tokyo",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function formatEvent(ev: DriveEvent, quietDrive: boolean): string | null {
	switch (ev.type) {
		case "drive_start":
			return quietDrive
				? null
				: dim(`[drive] start${ev.topic ? `: ${clean(ev.topic)}` : ""}`);
		case "drive_stage":
			return quietDrive ? null : dim(`[${ev.stage}] ${clean(ev.summary)}`);
		case "drive_tool":
			return quietDrive
				? null
				: dim(`[${ev.stage}] ${ev.blocked ? "⛔ " : "→ "}${clean(ev.summary)}`);
		case "drive_thought":
			return quietDrive
				? null
				: dim(
						`[${ev.stage}] 💭 ${clean(ev.text)}${ev.userFocus ? ` (user: ${clean(ev.userFocus)})` : ""}`,
					);
		case "drive_error":
			return yellow(
				`[drive error] ${clean(ev.message)} (retry in ${Math.round(ev.backoffMs / 1000)}s)`,
			);
		case "feed_update":
			return quietDrive
				? null
				: dim(
						`[feed] ${ev.feedCount} feeds, +${ev.newItems} new${ev.errors.length ? ` (${ev.errors.length} err)` : ""}`,
					);
		case "dev_proposed":
			return yellow(
				`[dev proposal] ${clean(ev.id)} 「${clean(ev.title)}」 — ${clean(ev.goal)} (/approve ${clean(ev.id)} または会話で承認)`,
			);
		case "dev_approved":
			return cyan(`[dev approved] ${clean(ev.id)} 「${clean(ev.title)}」`);
		case "dev_rejected":
			return dim(
				`[dev rejected] ${clean(ev.id)} 「${clean(ev.title)}」 (${clean(ev.reason)})`,
			);
		case "dev_completed":
			return cyan(
				`[dev completed] ${clean(ev.id)} 「${clean(ev.title)}」 — ${clean(ev.summary)}`,
			);
		case "ask_created":
			return quietDrive
				? null
				: dim(
						`[ask] +${ev.kind}: ${clean(ev.topic)} — ${clean(ev.text.slice(0, 70))}`,
					);
		case "user_turn_end":
			return `${cyan("JARVIS>")} ${clean(ev.reply)}`;
		case "ask_spoken":
			return `${cyan("JARVIS>")} ${clean(ev.utterance)}`;
		case "ask_held":
			return quietDrive ? null : dim(`[gate] hold: ${clean(ev.reason)}`);
		case "ask_dropped":
			return quietDrive ? null : dim(`[gate] drop: ${clean(ev.reason)}`);
		case "knowledge_unknown_added":
			return quietDrive
				? null
				: dim(
						`[knowledge] ? 未知登録 ${ev.id}: ${clean(ev.topic)} — ${clean(ev.question)}`,
					);
		case "knowledge_unknown_triaged":
			return quietDrive
				? null
				: dim(
						`[curiosity] 未知判定 ${ev.id} -> ${ev.status}: ${clean(ev.topic)} (${clean(ev.reason)})`,
					);
		case "executive_tool":
			return dim(`[exec] → ${clean(ev.summary)}`);
		case "quiet_changed":
			return dim(
				ev.until === null
					? "[quiet] 解除"
					: `[quiet] ${localTime(ev.until)} まで自発発話を控える`,
			);
		case "paused_changed":
			return dim(ev.paused ? "[drive] 一時停止" : "[drive] 再開");
		case "budget_stop":
			return yellow(
				`[budget] 上限到達のため停止 ($${ev.spentUsd.toFixed(4)} / $${ev.limitUsd.toFixed(2)})`,
			);
		default:
			return null;
	}
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		process.stdout.write(HELP_TEXT);
		return;
	}

	if (opts.fresh) resetPersonData(opts.config.dataDir);
	const store = createPersonStore(opts.config.dataDir);
	const sandbox = createSandbox(store.sandboxDir);

	// Seed initial interests.
	if (opts.interests.length > 0) {
		for (const topic of opts.interests) {
			store.seedInterest(topic, "起動時に指定された興味の種");
		}
	} else if (store.listInterests().length === 0) {
		for (const seed of DEFAULT_SEEDS) {
			store.seedInterest(seed.topic, seed.why);
		}
	}

	// Register feeds.
	if (!opts.noDefaultFeeds && store.listFeeds().length === 0) {
		for (const feed of DEFAULT_FEEDS) store.addFeed(feed.name, feed.url);
	}
	for (const url of opts.feeds) store.addFeed(url, url);

	const luna = createLunaClient({
		model: opts.config.model,
		store,
		maxUsd: opts.config.maxUsd,
		today: () => localTime(Date.now()),
	});

	let writeLine = (line: string) => {
		process.stdout.write(`${line}\n`);
	};

	const runtime = createPersonRuntime({
		store,
		sandbox,
		luna,
		config: opts.config,
		emit: (ev) => {
			const line = formatEvent(ev, opts.config.quietDrive);
			if (line) writeLine(line);
		},
	});

	const shutdown = async () => {
		writeLine(dim("\n停止中..."));
		await runtime.stop();
	};

	process.stdout.write(
		[
			cyan(`=== person (Neuro inside × JARVIS outside) ===`),
			dim(
				`model=${opts.config.model} data=${opts.config.dataDir} maxUsd=${opts.config.maxUsd === 0 ? "unlimited" : `$${opts.config.maxUsd}`} speakInterval=${opts.config.speakIntervalSec}s`,
			),
			dim(
				`interests=${store.listInterests().length} wiki=${store.listWiki().length} feeds=${store.listFeeds().length} (/help でコマンド一覧)`,
			),
			"",
		].join("\n"),
	);

	if (opts.autonomousOnlyMin !== null) {
		const durationMs = opts.autonomousOnlyMin * 60_000;
		writeLine(dim(`自律モードのみ ${opts.autonomousOnlyMin} 分間実行します。`));
		runtime.start();
		await new Promise<void>((resolveWait) => {
			const timer = setTimeout(resolveWait, durationMs);
			const stopEarly = () => {
				clearTimeout(timer);
				resolveWait();
			};
			process.once("SIGINT", stopEarly);
			process.once("SIGTERM", stopEarly);
		});
		await shutdown();
		const u = store.usageSummary();
		writeLine(dim(`完了: calls=${u.calls} spent=$${u.usd.toFixed(4)}`));
		return;
	}

	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
		prompt: "you> ",
	});
	writeLine = (line: string) => printAbove(rl, process.stdout, line);

	if (process.stdin.isTTY) {
		emitKeypressEvents(process.stdin, rl);
		let typingTimer: ReturnType<typeof setTimeout> | null = null;
		process.stdin.on("keypress", () => {
			runtime.setUserTyping(true);
			if (typingTimer) clearTimeout(typingTimer);
			typingTimer = setTimeout(() => runtime.setUserTyping(false), 3_000);
		});
	}

	const handleCommand = async (raw: string): Promise<boolean> => {
		const [cmd, ...rest] = raw.trim().split(/\s+/u);
		const arg = rest.join(" ").trim();
		switch (cmd) {
			case "/quit":
			case "/exit":
				return true;
			case "/help":
				writeLine(HELP_TEXT.trimEnd());
				return false;
			case "/status": {
				const st = runtime.status();
				const activeKnowledgeUnknowns = store.listKnowledgeUnknowns([
					"open",
					"pursue",
				]).length;
				writeLine(
					[
						`running=${st.running} paused=${st.paused} busy=${st.foregroundBusy} unanswered=${st.unansweredProactive} knowledgeUnknowns=${activeKnowledgeUnknowns}`,
						`quietUntil=${st.quietUntil ? localTime(st.quietUntil) : "none"}`,
						`usage: calls=${st.usage.calls} spent=$${st.usage.usd.toFixed(4)}`,
						`drive: running=${st.drive.running} stage=${st.drive.lastStage ?? "-"} userFocus=${clean(st.drive.lastUserFocus ?? "-")} lastError=${st.drive.lastError ?? "-"}`,
					].join("\n"),
				);
				return false;
			}
			case "/interests": {
				const list = store.listInterests();
				writeLine(
					list.length === 0
						? "(興味なし)"
						: list
								.map(
									(i) =>
										`- [${i.axis}/${i.status}] ${i.id} ${clean(i.topic)} (steps=${i.steps}, stale=${i.staleSteps}${i.derivedFrom ? `, from=${i.derivedFrom}` : ""})\n  ${dim(clean(i.why))}`,
								)
								.join("\n"),
				);
				return false;
			}
			case "/seed": {
				if (!arg) {
					writeLine("usage: /seed <topic>");
					return false;
				}
				const res = store.seedInterest(arg, "ユーザーが /seed で追加");
				writeLine(
					res.created
						? `種を植えました: ${res.node.id} ${clean(res.node.topic)}`
						: `既存の興味を更新しました: ${res.node.id} ${clean(res.node.topic)}`,
				);
				return false;
			}
			case "/wiki": {
				const list = arg
					? store.searchWiki(arg, 10)
					: store.listWiki().slice(0, 15);
				writeLine(
					list.length === 0
						? "(Wikiなし)"
						: list
								.map(
									(w) =>
										`- ${w.id} [${w.origins.join(",")}] ${clean(w.title)}${w.openQuestions.length ? ` (未解決 ${w.openQuestions.length})` : ""}\n  ${dim(clean(w.summary))}${w.openQuestions.length ? `\n  ${dim(`? ${clean(w.openQuestions[0] ?? "")}`)}` : ""}`,
								)
								.join("\n"),
				);
				return false;
			}
			case "/read": {
				if (!arg) {
					writeLine("usage: /read <id>");
					return false;
				}
				const note = store.readWiki(arg);
				writeLine(
					note
						? `# ${clean(note.title)} [${note.origins.join(",")}]\nrefs: ${note.refs.join(", ") || "-"}\n\n${clean(note.body)}`
						: `見つかりません: ${arg}`,
				);
				return false;
			}
			case "/memory": {
				if (arg === "user" || arg === "self") {
					const list =
						arg === "user" ? store.userMemories(20) : store.selfMemories(20);
					writeLine(
						list.length === 0
							? `(${arg} 記憶なし)`
							: list
									.map((m) => `- ${m.id} [${m.origin}] ${clean(m.text)}`)
									.join("\n"),
					);
					return false;
				}
				if (arg) {
					const list = store.searchMemories(arg, 12);
					writeLine(
						list.length === 0
							? "(該当なし)"
							: list
									.map(
										(m) =>
											`- ${m.id} [${m.subject}/${m.origin}] ${clean(m.text)}`,
									)
									.join("\n"),
					);
					return false;
				}
				const users = store.userMemories(10);
				const unknowns = store.openUnknowns(8);
				const selves = store.selfMemories(10);
				writeLine(
					[
						"--- user ---",
						...(users.length
							? users.map((m) => `- ${m.id} [${m.origin}] ${clean(m.text)}`)
							: ["(なし)"]),
						"--- user unknowns ---",
						...(unknowns.length
							? unknowns.map(
									(u) => `- ${u.id} [${clean(u.topic)}] ${clean(u.question)}`,
								)
							: ["(なし)"]),
						"--- self ---",
						...(selves.length
							? selves.map((m) => `- ${m.id} [${m.origin}] ${clean(m.text)}`)
							: ["(なし)"]),
					].join("\n"),
				);
				return false;
			}
			case "/unknowns": {
				const userUnks = store.openUnknowns(10);
				const pursueUnks = store.listKnowledgeUnknowns(["pursue"]);
				const openUnks = store.listKnowledgeUnknowns(["open"]);
				const closedUnks = store
					.listKnowledgeUnknowns(["resolved", "dismissed"])
					.slice(-8);
				writeLine(
					[
						"--- user unknowns (open) ---",
						...(userUnks.length
							? userUnks.map(
									(u) => `- ${u.id} [${clean(u.topic)}] ${clean(u.question)}`,
								)
							: ["(なし)"]),
						"--- knowledge unknowns (pursue) ---",
						...(pursueUnks.length
							? pursueUnks.map(
									(u) =>
										`- ${u.id} [${clean(u.topic)}] ${clean(u.question)}${u.verdictReason ? `\n  ${dim(clean(u.verdictReason))}` : ""}`,
								)
							: ["(なし)"]),
						"--- knowledge unknowns (open) ---",
						...(openUnks.length
							? openUnks.map(
									(u) =>
										`- ${u.id} [${clean(u.topic)}] ${clean(u.question)}${u.sourceRef ? `\n  ${dim(`src: ${clean(u.sourceRef)}`)}` : ""}`,
								)
							: ["(なし)"]),
						"--- knowledge unknowns (recent closed) ---",
						...(closedUnks.length
							? closedUnks.map(
									(u) =>
										`- [${u.status}] ${u.id} [${clean(u.topic)}] ${clean(u.question)}${u.verdictReason ? `\n  ${dim(clean(u.verdictReason))}` : ""}`,
								)
							: ["(なし)"]),
					].join("\n"),
				);
				return false;
			}
			case "/asks": {
				const list = store.listAsks().slice(-15);
				writeLine(
					list.length === 0
						? "(事前作成 ask なし)"
						: list
								.map(
									(a) =>
										`- [${a.status}/${a.kind}] ${a.id} ${clean(a.topic)}\n  ${clean(a.text)}\n  ${dim(clean(a.whyForUser))}`,
								)
								.join("\n"),
				);
				return false;
			}
			case "/sandbox": {
				const files = sandbox.list();
				writeLine(
					files.length === 0
						? `(空) ${sandbox.dir}`
						: `${sandbox.dir}\n${files.map((f) => `- ${f}`).join("\n")}`,
				);
				return false;
			}
			case "/proposals": {
				const list = store.listDevProposals();
				writeLine(
					list.length === 0
						? "(開発提案なし)"
						: list
								.map(
									(p) =>
										`- [${p.status}] ${p.id} ${clean(p.title)}\n  目的: ${clean(p.goal)}${p.plan ? `\n  計画: ${clean(p.plan)}` : ""}${p.resultSummary ? `\n  結果: ${clean(p.resultSummary)}` : ""}${p.decisionReason ? `\n  理由: ${clean(p.decisionReason)}` : ""}`,
								)
								.join("\n"),
				);
				return false;
			}
			case "/approve": {
				if (!arg) {
					writeLine("usage: /approve <id>");
					return false;
				}
				const updated = runtime.approveDevelopment(arg);
				if (!updated) {
					writeLine(`承認できません（未発見またはpending以外）: ${arg}`);
				}
				return false;
			}
			case "/reject": {
				const id = rest[0]?.trim() ?? "";
				const reason = rest.slice(1).join(" ").trim() || undefined;
				if (!id) {
					writeLine("usage: /reject <id> [reason]");
					return false;
				}
				const updated = runtime.rejectDevelopment(id, reason);
				if (!updated) {
					writeLine(`却下できません（未発見または解決済み）: ${id}`);
				}
				return false;
			}
			case "/feeds": {
				const sources = store.listFeeds();
				const items = store.recentFeedItems(8);
				writeLine(
					[
						...sources.map(
							(s) =>
								`- ${s.name}: ${s.url}${s.lastError ? ` [err: ${clean(s.lastError)}]` : ""}`,
						),
						"",
						"最近の記事:",
						...items.map(
							(i) =>
								`- [${i.read ? "read" : "NEW"}] (${i.feedName}) ${clean(i.title)}`,
						),
					].join("\n"),
				);
				return false;
			}
			case "/feed": {
				if (rest[0] === "add" && rest[1]) {
					const url = rest[1];
					const added = store.addFeed(url, url);
					writeLine(
						added.created
							? `フィードを追加しました: ${url}`
							: `登録済みです: ${url}`,
					);
					return false;
				}
				writeLine("usage: /feed add <url>");
				return false;
			}
			case "/drive": {
				const d = runtime.status().drive;
				writeLine(
					[
						`running=${d.running} stage=${d.lastStage ?? "-"} topic=${d.lastInterestTopic ?? "-"}`,
						`userFocus=${clean(d.lastUserFocus ?? "-")}`,
						`thought=${clean(d.lastThought ?? "-")}`,
						"recent:",
						...d.recentActions.map((a) => `  - ${clean(a)}`),
					].join("\n"),
				);
				return false;
			}
			case "/quiet": {
				const min = arg === "" ? 30 : Number(arg);
				if (!Number.isFinite(min) || min < 0) {
					writeLine("usage: /quiet [minutes]");
					return false;
				}
				runtime.setQuiet(min);
				return false;
			}
			case "/pause":
				runtime.pause();
				return false;
			case "/resume":
				runtime.resume();
				return false;
			case "/forget": {
				if (!arg) {
					writeLine("usage: /forget <query_or_id>");
					return false;
				}
				const count = store.forgetMemories(arg);
				writeLine(`忘却しました: ${count} 件`);
				return false;
			}
			default:
				writeLine(`不明なコマンド: ${cmd} (/help)`);
				return false;
		}
	};

	runtime.start();
	rl.prompt();

	let closing = false;
	const closeAll = async () => {
		if (closing) return;
		closing = true;
		rl.close();
		await shutdown();
		const u = store.usageSummary();
		process.stdout.write(
			dim(`完了: calls=${u.calls} spent=$${u.usd.toFixed(4)}\n`),
		);
	};

	process.once("SIGINT", () => {
		void closeAll();
	});
	process.once("SIGTERM", () => {
		void closeAll();
	});

	for await (const line of rl) {
		const trimmed = line.trim();
		runtime.setUserTyping(false);
		if (!trimmed) {
			rl.prompt();
			continue;
		}
		if (trimmed.startsWith("/")) {
			const quit = await handleCommand(trimmed);
			if (quit) {
				await closeAll();
				return;
			}
			rl.prompt();
			continue;
		}
		try {
			await runtime.submitUserMessage(trimmed);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			writeLine(yellow(`[error] ${clean(msg)}`));
		}
		rl.prompt();
	}
	await closeAll();
}

main().catch((error) => {
	const msg = error instanceof Error ? error.message : String(error);
	process.stderr.write(`person failed: ${msg}\n`);
	process.exit(1);
});
