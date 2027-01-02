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
const shortCache = { type: "ephemeral", ttl: "5m" } as const;
const effort = (level: ToolTurnRequest["effort"]) =>
	level === "none" || level === "minimal" ? "low" : level;
const maxOutput = (n: number, level: ToolTurnRequest["effort"]) =>
	Math.min(
		16000,
		n + (level === "medium" ? 4000 : level === "low" ? 2800 : 6000),
	);

// Prefix hints describe boundaries in this request only. Never replay a stored
// block (in particular, after a withdrawal or a change in source material).
function cachedBlocks(
	text: string,
	prefix?: string,
	cacheEnd = false,
): Anthropic.TextBlockParam[] {
	if (
		!prefix?.trim() ||
		!text.startsWith(prefix) ||
		!text.slice(prefix.length).trim()
	)
		return [{ type: "text", text, cache_control: shortCache }];
	return [
		{
			type: "text",
			text: text.slice(0, prefix.length),
			cache_control: shortCache,
		},
		{
			type: "text",
			text: text.slice(prefix.length),
			...(cacheEnd ? { cache_control: shortCache } : {}),
		},
	];
}

function referenceBlocks(text: string, prefix?: string) {
	// Split only at the JSON field boundary generated for this request.
	if (
		!prefix?.endsWith(",") ||
		!text.startsWith(prefix) ||
		!text.slice(prefix.length).trim()
	)
		return undefined;
	return cachedBlocks(text, prefix);
}

function messages(
	items: readonly ToolContinuationItem[],
	prefix?: ToolTurnRequest["cachePrefix"],
) {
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
	for (const [i, item] of items.entries()) {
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
			if (i === 0 && item.role === "user" && prefix?.history === 0) {
				const blocks = referenceBlocks(item.content, prefix.firstUser);
				if (blocks) {
					for (const block of blocks) push("user", block);
					continue;
				}
			}
			push(item.role, {
				type: "text",
				text: item.content,
				...(i + 1 === prefix?.history ? { cache_control: shortCache } : {}),
			});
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
	const cache = input.model === "claude-haiku-5-5";
	async function send(
		layer: UsageLayer,
		params: Anthropic.MessageCreateParamsNonStreaming,
		signal: AbortSignal,
		display?: ToolTurnRequest,
	) {
		signal.throwIfAborted();
		const searches = layer === "search" ? maxSearch : 0;
		const ceiling =
			maximumCallUsd(
				"anthropic",
				input.model,
				params.max_tokens,
				cache ? "possible" : "disabled",
			) +
			searches * searchFee;
		const reservation = input.store.reserveUsage(ceiling, input.maxUsd);
		if (typeof reservation === "number")
			throw new BudgetExceededError(reservation, input.maxUsd);
		let response: Anthropic.Message;
		if (display?.onProgress) {
			const progress = display.onProgress;
			const stream = client.messages.stream(params, { signal });
			// Text can precede a tool_use block. Only the terminal may preview it.
			// A pending report must pass the delivery check before any display.
			if (!display.holdReport) {
				const kind = display.tools.length ? "preview" : "reply";
				let toolStarted = false;
				const decode = display.replySchema ? replyDecoder() : undefined;
				stream.on("streamEvent", (e) => {
					if (signal.aborted || toolStarted) return;
					if (
						e.type === "content_block_start" &&
						e.content_block.type === "tool_use"
					) {
						toolStarted = true;
						progress({ kind: "discard" });
						return;
					}
					if (e.type !== "content_block_delta" || e.delta.type !== "text_delta")
						return;
					const delta = decode ? decode(e.delta.text) : e.delta.text;
					if (delta) progress({ kind, delta });
				});
			}
			response = await stream.finalMessage();
		} else {
			response = await client.messages.create(params, { signal });
		}
		if (response.model !== input.model) throw Error("usage_model_mismatch");
		if (!response.usage) throw Error("missing_usage");
		const u = anthropicUsage(response.model, response.usage, response.id);
		// Some streams report only the aggregate. All requested writes here use 5m.
		if (cache && u.cacheWriteTokens)
			u.cacheWrite5mTokens =
				response.usage.cache_creation?.ephemeral_5m_input_tokens ??
				u.cacheWriteTokens;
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
			// At most four breakpoints: shared tools, system, history, and the
			// moving end of the tool loop. A final tool-free call has no next round.
			const prefix = cache ? req.cachePrefix : undefined;
			const sharedTools = prefix?.tools ?? req.tools.length;
			const { response, usd } = await send(
				req.layer,
				{
					...base,
					max_tokens: maxOutput(req.maxOutputTokens ?? 1500, req.effort),
					system: cache
						? cachedBlocks(req.instructions, prefix?.instructions)
						: req.instructions,
					messages: messages(req.input, prefix),
					...(cache && req.tools.length ? { cache_control: shortCache } : {}),
					output_config: {
						effort: effort(req.effort),
						...(req.replySchema
							? { format: zodOutputFormat(req.replySchema) }
							: {}),
					},
					...(req.tools.length
						? {
								tools: req.tools.map((t, i) => ({
									name: t.name,
									description: t.description,
									input_schema: t.parameters as Anthropic.Tool.InputSchema,
									...(cache && i + 1 === sharedTools
										? { cache_control: shortCache }
										: {}),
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
			const content = cache
				? (referenceBlocks(req.prompt, req.cachePromptPrefix) ?? req.prompt)
				: req.prompt;
			const { response, usd } = await send(
				req.layer,
				{
					...base,
					system: cache
						? cachedBlocks(req.instructions, req.cacheInstructionsPrefix, true)
						: req.instructions,
					messages: [{ role: "user", content }],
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
			// With caching enabled, Claude also caches server tool results between
			// successive searches inside this single request.
			const system =
				"今日は " +
				input.today() +
				" です。Web 検索で確認した事実・数字・日付・固有名詞と不確かな点を分け、参照URLを添えて簡潔な日本語でまとめてください。";
			const { response } = await send(
				"search",
				{
					...base,
					system: cache ? cachedBlocks(system) : system,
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
