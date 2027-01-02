import type { TurnProgress } from "./stream.ts";

export const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
export const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;

export function clean(s: string): string {
	let out = "";
	for (const ch of s) {
		const code = ch.codePointAt(0) ?? 0;
		if (code === 9 || code === 10 || (code >= 32 && (code < 127 || code > 159)))
			out += ch;
	}
	return out;
}

const tools: Record<string, string> = {
	web_search: "ウェブを検索中",
	request_research: "調査依頼を処理中",
	fetch_url: "ページを取得中",
	memory_search: "記憶を検索中",
	wiki_read: "調査メモを確認中",
	wiki_write: "調査メモを保存中",
	sandbox_read: "資料を読み込み中",
	sandbox_run: "実行中",
};

// The readline prompt is restored once per turn, never once per token.
export function createTurnOutput(out: {
	write(text: string): unknown;
	readonly isTTY?: boolean;
	readonly columns?: number;
	readonly rows?: number;
}) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let section: "summary" | "reply" | undefined;
	let shown = "";
	let space = "";
	let busy = false;
	let previewText = "";
	let previewRows = 0;
	// The prompt and other output are suspended for this turn. Erase only
	// the transient lines below the last committed line, including on errors.
	const erasePreview = () => {
		if (!previewRows) return "";
		const up = previewRows > 1 ? `\x1b[${previewRows - 1}A` : "";
		previewRows = 0;
		return "\r" + up + "\x1b[J";
	};
	const discard = () => {
		previewText = "";
		if (previewRows) out.write(erasePreview());
	};
	const endLine = () => {
		discard();
		if (timer) {
			clearInterval(timer);
			timer = undefined;
			out.write("\r\x1b[2K");
		}
		if (section) out.write("\n");
		section = undefined;
		space = "";
	};
	const preview = (value: string) => {
		// Redirected output cannot undo a provisional answer. Keep the live
		// area small enough to avoid pushing it into terminal scrollback.
		if (!out.isTTY) return;
		const width = (out.columns ?? 80) - 1;
		const height = Math.min(6, (out.rows ?? 24) - 1);
		if (width < 16 || height < 1) return;
		const text = clean(value).replaceAll("\t", "  ");
		if (!previewRows) {
			if (!text.trim()) return;
			endLine();
		}
		const lines = Bun.wrapAnsi(previewText + text, width - 10, {
			hard: true,
			wordWrap: false,
			trim: false,
		}).split("\n");
		const next = lines.slice(-height).join("\n");
		// Append ordinary deltas. Redraw only when the visible window scrolls
		// or a width change reflows a line.
		const append =
			previewRows && lines.length <= height && next.startsWith(previewText);
		const prefix = append ? "" : erasePreview() + dim("[生成中] ");
		const chunk = append ? next.slice(previewText.length) : next;
		previewText = next;
		previewRows = Math.min(height, lines.length);
		out.write(prefix + chunk.replaceAll("\n", "\r\n          "));
	};
	const waiting = (label: string) => {
		endLine();
		const status = dim(`[exec] ${label}…`);
		if (!out.isTTY) {
			out.write(status + "\n");
			return;
		}
		out.write(status);
		const start = Date.now();
		timer = setInterval(
			() =>
				out.write(
					`\r\x1b[2K${status} ${dim(Math.floor((Date.now() - start) / 1000) + "秒")}`,
				),
			1000,
		);
	};
	const delta = (kind: "summary" | "reply", value: string) => {
		if (section !== kind) endLine();
		// Keep the display in step with the trimmed text in chat.jsonl,
		// preserving spaces and line breaks across packet boundaries.
		const text = space + clean(value);
		const content = section ? text : text.trimStart();
		const chunk = content.trimEnd();
		space = content.slice(chunk.length);
		if (!chunk) return;
		if (!section) {
			out.write(kind === "reply" ? cyan("JARVIS>") + " " : dim("[思考要約] "));
			section = kind;
		}
		if (kind === "reply") shown += chunk;
		out.write(kind === "summary" ? dim(chunk) : chunk);
	};
	return {
		get active() {
			return busy;
		},
		begin() {
			busy = true;
			shown = "";
			waiting("考えています");
		},
		discard,
		progress(event: TurnProgress) {
			if (!busy) return;
			switch (event.kind) {
				case "preview":
					preview(event.delta);
					break;
				case "discard":
					if (previewRows) waiting("処理中");
					break;
				case "thinking":
					if (!timer && out.isTTY) waiting("考えています");
					break;
				case "tool":
					shown = "";
					waiting(tools[event.name] ?? clean(event.name));
					break;
				default:
					delta(event.kind, event.delta);
			}
		},
		line(text: string) {
			endLine();
			out.write(text + "\n");
		},
		finish(reply?: string) {
			if (!busy) return;
			if (reply !== undefined) {
				const final = clean(reply);
				if (!final.startsWith(shown)) {
					endLine();
					shown = "";
				}
				space = "";
				if (final.length > shown.length)
					delta("reply", final.slice(shown.length));
			}
			endLine();
			busy = false;
		},
	};
}
