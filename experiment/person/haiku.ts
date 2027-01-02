import type Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { createClaudeClient } from "../../standalone/claude.ts";
import { factoringFetch } from "../../standalone/schema.ts";
import {
	anthropicUsage,
	maximumCallUsd,
	usageUsd,
} from "../../standalone/usage.ts";
import {
	BudgetExceededError,
	StructuredOutputError,
	type LunaClient,
	type ToolTurnRequest,
	type ToolContinuationItem,
} from "./luna.ts";
import { replyDecoder } from "./stream.ts";
import type { PersonStore } from "./store.ts";
import type { UsageLayer, SearchSource } from "./types.ts";

const searchFee = 0.01;
const maxSearch = 3;
const effort = (level: ToolTurnRequest["effort"]) =>
	level === "none" || level === "minimal" ? "low" : level;
const maxOutput = (n: number, level: ToolTurnRequest["effort"]) =>
	Math.min(
		16000,
		n + (level === "medium" ? 4000 : level === "low" ? 2800 : 6000),
	);

function messages(items: readonly ToolContinuationItem[]) {
	const result: Anthropic.MessageParam[] = [];
	function push(
		role: "user" | "assistant",
		block: Anthropic.ContentBlockParam,
	) {
		const prior = result.at(-1);
		if (prior?.role === role && Array.isArray(prior.content))
			prior.content.push(block);
		else result.push({ role, content: [block] });
	}
	for (const item of items) {
		if (item.type === "function_call") {
			push("assistant", {
				type: "tool_use",
				id: item.call_id,
				name: item.name,
				input: JSON.parse(item.arguments),
			});
		} else if (
			item.type === "function_call_output" &&
			item.call_id &&
			typeof item.output === "string"
		) {
			push("user", {
				type: "tool_result",
				tool_use_id: item.call_id,
				content: item.output,
			});
		} else if (
			"role" in item &&
			(item.role === "user" || item.role === "assistant") &&
			typeof item.content === "string"
		) {
			push(item.role, { type: "text", text: item.content });
		} else throw Error("unsupported_person_message");
	}
	return result;
}

function textOf(response: Anthropic.Message) {
	return response.content
		.flatMap((b) => (b.type === "text" ? [b.text] : []))
		.join("")
		.trim();
}

export function createHaikuClient(input: {
	readonly model: string;
	readonly store: Pick<PersonStore, "reserveUsage" | "appendUsage">;
	readonly maxUsd: number;
	readonly today: () => string;
	readonly client?: Anthropic;
}): LunaClient {
	const client =
		input.client ??
		createClaudeClient({
			maxRetries: 0,
			timeout: 90000,
			fetch: factoringFetch,
		});
	if (!Number.isFinite(input.maxUsd) || input.maxUsd < 0)
		throw Error("invalid budget");
	async function send(
		layer: UsageLayer,
		params: Anthropic.MessageCreateParamsNonStreaming,
		signal: AbortSignal,
		display?: ToolTurnRequest,
	) {
		signal.throwIfAborted();
		const searches = layer === "search" ? maxSearch : 0;
		const ceiling =
			maximumCallUsd("anthropic", input.model, params.max_tokens, "disabled") +
			searches * searchFee;
		const reservation = input.store.reserveUsage(ceiling, input.maxUsd);
		if (typeof reservation === "number")
			throw new BudgetExceededError(reservation, input.maxUsd);
		let response: Anthropic.Message;
		if (display?.onProgress) {
			const progress = display.onProgress;
			const stream = client.messages.stream(params, { signal });
			// A text block can precede a tool call. Wait for the completed round
			// when tools are available so provisional text never appears as a reply.
			if (!display.holdReport && display.tools.length === 0) {
				const decode = display.replySchema ? replyDecoder() : undefined;
				stream.on("streamEvent", (e) => {
					if (
						signal.aborted ||
						e.type !== "content_block_delta" ||
						e.delta.type !== "text_delta"
					)
						return;
					const delta = decode ? decode(e.delta.text) : e.delta.text;
					if (delta) progress({ kind: "reply", delta });
				});
			}
			response = await stream.finalMessage();
		} else {
			response = await client.messages.create(params, { signal });
		}
		if (response.model !== input.model) throw Error("usage_model_mismatch");
		if (!response.usage) throw Error("missing_usage");
		const u = anthropicUsage(response.model, response.usage, response.id);
		const count = response.usage.server_tool_use?.web_search_requests ?? 0;
		if (!Number.isSafeInteger(count) || count < 0 || count > searches)
			throw Error("invalid_search_usage");
		const usd = usageUsd(u) + count * searchFee;
		input.store.appendUsage({ at: Date.now(), layer, ...u, usd }, reservation);
		signal.throwIfAborted();
		if (
			response.stop_reason !== "end_turn" &&
			response.stop_reason !== "tool_use"
		)
			throw Error("claude_stop_" + response.stop_reason);
		return { response, usd };
	}
	const base = { model: input.model, service_tier: "standard_only" } as const;
	return {
		async completeTools(req, signal) {
			const { response, usd } = await send(
				req.layer,
				{
					...base,
					max_tokens: maxOutput(req.maxOutputTokens ?? 1500, req.effort),
					system: req.instructions,
					messages: messages(req.input),
					output_config: {
						effort: effort(req.effort),
						...(req.replySchema
							? { format: zodOutputFormat(req.replySchema) }
							: {}),
					},
					...(req.tools.length
						? {
								tools: req.tools.map((t) => ({
									name: t.name,
									description: t.description,
									input_schema: t.parameters as Anthropic.Tool.InputSchema,
								})),
								...(req.parallelToolCalls === false
									? {
											tool_choice: {
												type: "auto",
												disable_parallel_tool_use: true,
											},
										}
									: {}),
							}
						: {}),
				},
				signal,
				req.layer === "executive" ? req : undefined,
			);
			const opaqueOutput: ToolContinuationItem[] = [];
			const toolCalls = [];
			for (const b of response.content) {
				if (b.type === "text" && b.text.trim())
					opaqueOutput.push({ role: "assistant", content: b.text });
				if (b.type !== "tool_use") continue;
				const args = JSON.stringify(b.input);
				toolCalls.push({ id: b.id, name: b.name, arguments: args });
				opaqueOutput.push({
					type: "function_call",
					call_id: b.id,
					name: b.name,
					arguments: args,
				});
			}
			return { text: textOf(response), toolCalls, opaqueOutput, usd };
		},
		async completeStructured(req, signal) {
			const { response, usd } = await send(
				req.layer,
				{
					...base,
					system: req.instructions,
					messages: [{ role: "user", content: req.prompt }],
					max_tokens: maxOutput(req.maxOutputTokens ?? 900, req.effort),
					output_config: {
						effort: effort(req.effort),
						format: zodOutputFormat(req.schema),
					},
				},
				signal,
			);
			const parsed = req.schema.safeParse(JSON.parse(textOf(response)));
			if (!parsed.success)
				throw new StructuredOutputError(req.schemaName, parsed.error.issues);
			return { value: parsed.data, usd };
		},
		async webSearch(query, signal) {
			const { response } = await send(
				"search",
				{
					...base,
					system:
						"今日は " +
						input.today() +
						" です。Web 検索で確認した事実・数字・日付・固有名詞と不確かな点を分け、参照URLを添えて簡潔な日本語でまとめてください。",
					messages: [{ role: "user", content: query }],
					max_tokens: maxOutput(2500, "low"),
					output_config: { effort: "low" },
					tools: [
						{
							type: "web_search_20250305",
							name: "web_search",
							max_uses: maxSearch,
						},
					],
				},
				signal,
			);
			const sources = new Map<string, SearchSource>();
			for (const b of response.content) {
				if (b.type === "web_search_tool_result" && Array.isArray(b.content))
					for (const { url, title } of b.content)
						sources.set(url, { url, title });
				if (b.type === "text")
					for (const c of b.citations ?? [])
						if (c.type === "web_search_result_location")
							sources.set(c.url, { url: c.url, title: c.title ?? c.url });
			}
			return {
				summary: textOf(response).slice(0, 6000),
				sources: [...sources.values()].slice(0, 10),
			};
		},
	};
}
