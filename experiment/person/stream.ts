import type OpenAI from "openai";
import type {
	Response,
	ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";

// Display only. These deltas never enter chat, memory, or the on-disk trace.
export type TurnProgress =
	| { kind: "thinking" }
	| { kind: "tool"; name: string }
	// Only a display that can erase text may show an uncommitted tool round.
	| { kind: "preview"; delta: string }
	| { kind: "discard" }
	| { kind: "summary" | "reply"; delta: string };
export type ProgressSink = (event: TurnProgress) => void;

// The followup schema puts the reply string first. Decode only complete JSON
// escapes. If the field order changes, wait for the validated final reply.
export function replyDecoder() {
	let buffer = "";
	let started = false;
	let done = false;
	return (delta: string) => {
		if (done) return "";
		buffer += delta;
		if (!started) {
			const prefix = /^\s*\{\s*"reply"\s*:\s*"/u.exec(buffer);
			if (!prefix) return "";
			buffer = buffer.slice(prefix[0].length);
			started = true;
		}
		let end = 0;
		while (end < buffer.length) {
			if (buffer[end] === '"') {
				done = true;
				break;
			}
			const size = buffer[end] !== "\\" ? 1 : buffer[end + 1] === "u" ? 6 : 2;
			if (end + size > buffer.length) break;
			end += size;
		}
		const text: string = JSON.parse('"' + buffer.slice(0, end) + '"');
		if (!done && /[\uD800-\uDBFF]$/u.test(text)) return "";
		buffer = buffer.slice(end);
		return text;
	};
}

export async function streamResponse(
	client: OpenAI,
	params: ResponseCreateParamsNonStreaming,
	signal: AbortSignal,
	emit: ProgressSink,
	summaryEnabled: boolean,
	mode: "plain" | "followup" | "report",
): Promise<Response> {
	const request = { ...params, stream: true as const };
	// A report is delivered only after checking its revision, so even a
	// summary must not preview an unconfirmed report.
	const showSummary = summaryEnabled && mode !== "report";
	const stream = await client.responses.create(
		!showSummary
			? request
			: {
					...request,
					instructions:
						params.instructions +
						"\n表示用の進捗要約は自然な日本語で短く書いてください。",
					reasoning: { ...params.reasoning, summary: "auto" },
				},
		{ signal },
	);
	const decode = mode === "followup" ? replyDecoder() : undefined;
	let commentary = false;
	let tools = false;
	let result: Response | undefined;
	for await (const event of stream) {
		signal.throwIfAborted();
		switch (event.type) {
			case "response.output_item.added":
				if (event.item.type === "function_call") tools = true;
				if (event.item.type === "message")
					commentary = event.item.phase === "commentary";
				break;
			case "response.reasoning_summary_text.delta":
				if (showSummary) emit({ kind: "summary", delta: event.delta });
				break;
			case "response.output_text.delta": {
				if (tools || mode === "report") break;
				if (commentary) {
					if (showSummary && mode === "plain")
						emit({ kind: "summary", delta: event.delta });
					break;
				}
				const delta = decode ? decode(event.delta) : event.delta;
				if (delta) emit({ kind: "reply", delta });
				break;
			}
			case "response.completed":
			case "response.failed":
			case "response.incomplete":
				result = event.response;
				break;
			case "error":
				throw new Error(event.message);
		}
	}
	signal.throwIfAborted();
	if (!result) throw new Error("回答の受信が途中で終了しました");
	return result;
}
