import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type {
	Response,
	ResponseCreateParamsNonStreaming,
	ResponseInputItem,
	ResponseOutputItem,
} from "openai/resources/responses/responses";
import type { ReasoningEffort } from "openai/resources/shared";
import type { z } from "zod";
import { apiKeyFromEnvironment } from "../../standalone/api-keys.ts";
import {
	maximumCallUsd,
	openaiUsage,
	usageUsd,
} from "../../standalone/usage.ts";
import { streamResponse, type ProgressSink } from "./stream.ts";
import type { PersonStore } from "./store.ts";
import type {
	DriveStage,
	SearchSource,
	ToolCallRequest,
	ToolSpec,
	UsageLayer,
	UsageRow,
	WebSearchResult,
} from "./types.ts";

export class BudgetExceededError extends Error {
	readonly spentUsd: number;
	readonly limitUsd: number;
	constructor(spentUsd: number, limitUsd: number) {
		super(
			`budget_insufficient (使用・未精算 / 上限): $${spentUsd.toFixed(4)} / $${limitUsd.toFixed(2)}`,
		);
		this.name = "BudgetExceededError";
		this.spentUsd = spentUsd;
		this.limitUsd = limitUsd;
	}
}

export class StructuredOutputError extends Error {
	constructor(
		readonly schemaName: string,
		readonly issues: readonly {
			readonly path: readonly PropertyKey[];
			readonly code: string;
		}[],
	) {
		super(
			`structured_output_invalid: ${schemaName} ${issues.map((issue) => issue.path.join(".") + " " + issue.code).join(", ")}`,
		);
		this.name = "StructuredOutputError";
	}
}

export type ToolContinuationItem = ResponseInputItem;

export interface ToolTurnRequest {
	/** Stable prefixes of tools, system instructions and input items, respectively. */
	readonly cachePrefix?: {
		readonly tools: number;
		readonly instructions: string;
		readonly history: number;
		/** A reference section in lieu of chat history for a tool round. */
		readonly firstUser?: string;
	};
	readonly layer: DriveStage | "executive";
	readonly effort: ReasoningEffort;
	readonly instructions: string;
	readonly input: readonly ResponseInputItem[];
	readonly tools: readonly ToolSpec[];
	readonly parallelToolCalls?: boolean;
	readonly replySchema?: z.ZodType;
	readonly onProgress?: ProgressSink;
	readonly holdReport?: boolean;
	readonly maxOutputTokens?: number;
}

export interface ToolTurnResult {
	readonly text: string;
	readonly toolCalls: readonly ToolCallRequest[];
	readonly opaqueOutput: readonly ToolContinuationItem[];
	readonly usd: number;
}

export interface StructuredRequest<T> {
	readonly cacheInstructionsPrefix?: string;
	/** A complete boundary between fields of this request's JSON object. */
	readonly cachePromptPrefix?: string;
	readonly layer: DriveStage | "executive" | "gate";
	readonly effort: ReasoningEffort;
	readonly instructions: string;
	readonly prompt: string;
	readonly schema: z.ZodType<T>;
	readonly schemaName: string;
	readonly maxOutputTokens?: number;
}

export interface LunaClient {
	completeTools(
		req: ToolTurnRequest,
		signal: AbortSignal,
	): Promise<ToolTurnResult>;
	completeStructured<T>(
		req: StructuredRequest<T>,
		signal: AbortSignal,
	): Promise<{ readonly value: T; readonly usd: number }>;
	webSearch(query: string, signal: AbortSignal): Promise<WebSearchResult>;
}

function outputTextOf(r: Response, omitCommentary = false): string {
	return r.output
		.flatMap((i) =>
			i.type === "message" && (!omitCommentary || i.phase !== "commentary")
				? i.content.flatMap((c) => (c.type === "output_text" ? [c.text] : []))
				: [],
		)
		.join("")
		.trim();
}

function extractCitations(r: Response): SearchSource[] {
	const seen = new Set<string>();
	const sources: SearchSource[] = [];
	for (const item of r.output) {
		if (item.type !== "message") continue;
		for (const part of item.content) {
			if (part.type !== "output_text") continue;
			for (const ann of part.annotations ?? []) {
				if (ann.type === "url_citation" && ann.url && !seen.has(ann.url)) {
					seen.add(ann.url);
					sources.push({
						title: (ann.title || ann.url).slice(0, 140),
						url: ann.url,
					});
				}
			}
		}
	}
	return sources.slice(0, 10);
}

function stripOpaqueReasoning(
	output: readonly ResponseOutputItem[],
): ToolContinuationItem[] {
	const items: ToolContinuationItem[] = [];
	for (const item of output) {
		if (item.type === "reasoning") {
			const { content: _private, ...opaque } = item;
			items.push(opaque);
		} else if (item.type === "message" || item.type === "function_call") {
			items.push(item);
		}
	}
	return items;
}

// Internal allowance per search tool call, in addition to model tokens.
const searchAllowance = 0.01;
const maxSearchCalls = 3;

function computeUsd(r: Response): {
	readonly usd: number;
	readonly row: Omit<UsageRow, "at" | "layer">;
} {
	if (!r.usage) throw Error("missing_usage: 予約額は未精算です");
	const u = openaiUsage(r.model, r.usage, r.id);
	const searches = r.output.filter((i) => i.type === "web_search_call").length;
	const usd = usageUsd(u) + searches * searchAllowance;
	return {
		usd,
		row: {
			model: u.model,
			inputTokens: u.inputTokens,
			outputTokens: u.outputTokens,
			cacheReadTokens: u.cacheReadTokens,
			cacheWriteTokens: u.cacheWriteTokens,
			reasoningTokens: u.reasoningTokens,
			usd,
			requestId: u.requestId,
		},
	};
}

function headroomFor(effort: ReasoningEffort): number {
	if (effort === "high" || effort === "xhigh") return 6_000;
	if (effort === "medium") return 4_000;
	return 2_800;
}

export function createLunaClient(input: {
	readonly model: string;
	readonly store: PersonStore;
	readonly maxUsd: number;
	readonly today: () => string;
	readonly client?: OpenAI;
	readonly summaryEnabled?: boolean;
}): LunaClient {
	const apiKey = input.client ? undefined : apiKeyFromEnvironment("openai");
	if (!input.client && !apiKey) {
		throw new Error(
			"OPEN_AI_API_KEY (or OPENAI_API_KEY) is not set in the environment.",
		);
	}
	const client =
		input.client ??
		new OpenAI({
			apiKey,
			maxRetries: 0,
			timeout: 90_000,
		});

	if (!Number.isFinite(input.maxUsd) || input.maxUsd < 0)
		throw Error("invalid budget");
	const reserve = (tokens: number, signal: AbortSignal, searches = 0) => {
		signal.throwIfAborted();
		const ceiling =
			maximumCallUsd("openai", input.model, tokens) +
			searches * searchAllowance;
		const reservation = input.store.reserveUsage(ceiling, input.maxUsd);
		if (typeof reservation === "number")
			throw new BudgetExceededError(reservation, input.maxUsd);
		return reservation;
	};
	const record = (
		layer: UsageLayer,
		r: Response,
		reservation: string,
	): number => {
		if (r.model !== input.model) throw Error("usage_model_mismatch");
		const { usd, row } = computeUsd(r);
		input.store.appendUsage({ at: Date.now(), layer, ...row }, reservation);
		return usd;
	};

	return {
		async completeTools(req, signal) {
			const maxOutput = Math.min(
				16_000,
				(req.maxOutputTokens ?? 1_500) + headroomFor(req.effort),
			);
			const params: ResponseCreateParamsNonStreaming = {
				model: input.model,
				instructions: req.instructions,
				input: [...req.input],
				store: false,
				service_tier: "default",
				reasoning: { effort: req.effort },
				max_output_tokens: maxOutput,
				...(req.replySchema
					? {
							text: {
								format: zodTextFormat(req.replySchema, "person_reply"),
							},
						}
					: {}),
				...(req.parallelToolCalls === undefined
					? {}
					: { parallel_tool_calls: req.parallelToolCalls }),
				tools: req.tools.map((t) => ({
					type: "function" as const,
					name: t.name,
					description: t.description,
					parameters: t.parameters,
					strict: false,
				})),
			};
			const stream = req.layer === "executive" ? req.onProgress : undefined;
			const reservation = reserve(maxOutput, signal);
			const response = stream
				? await streamResponse(
						client,
						params,
						signal,
						stream,
						input.summaryEnabled ?? true,
						req.holdReport ? "report" : req.replySchema ? "followup" : "plain",
					)
				: await client.responses.create(params, { signal });
			const usd = record(req.layer, response, reservation);
			signal.throwIfAborted();
			if (
				stream &&
				(response.status === "failed" || response.status === "incomplete")
			)
				throw new Error(
					response.error?.message ??
						response.incomplete_details?.reason ??
						"回答を完了できませんでした",
				);
			const text = outputTextOf(response, !!stream);
			const toolCalls = response.output.flatMap((i) =>
				i.type === "function_call"
					? [{ id: i.call_id, name: i.name, arguments: i.arguments }]
					: [],
			);
			return {
				text,
				toolCalls,
				opaqueOutput: stripOpaqueReasoning(response.output),
				usd,
			};
		},

		async completeStructured<T>(
			req: StructuredRequest<T>,
			signal: AbortSignal,
		) {
			const maxOutput = Math.min(
				16_000,
				(req.maxOutputTokens ?? 900) + headroomFor(req.effort),
			);
			const format = zodTextFormat(req.schema, req.schemaName);
			const reservation = reserve(maxOutput, signal);
			const response = await client.responses.create(
				{
					model: input.model,
					instructions: req.instructions,
					input: req.prompt,
					store: false,
					service_tier: "default",
					reasoning: { effort: req.effort },
					max_output_tokens: maxOutput,
					text: { format },
				},
				{ signal },
			);
			const usd = record(req.layer, response, reservation);
			signal.throwIfAborted();
			const text = outputTextOf(response);
			const parsed = req.schema.safeParse(JSON.parse(text));
			if (!parsed.success)
				throw new StructuredOutputError(req.schemaName, parsed.error.issues);
			return { value: parsed.data, usd };
		},

		async webSearch(query, signal) {
			const maxOutput = 2500 + headroomFor("low");
			const reservation = reserve(maxOutput, signal, maxSearchCalls);
			const response = await client.responses.create(
				{
					model: input.model,
					instructions: [
						`今日は ${input.today()} です。`,
						"与えられた調べものに対して Web 検索を行い、確認できた事実・数字・日付・固有名詞を簡潔な日本語でまとめてください。",
						"不確かなことと確認できたことを分け、参照した URL があれば本文にも自然な形で残してください。",
					].join("\n"),
					input: query,
					store: false,
					service_tier: "default",
					reasoning: { effort: "low" },
					max_output_tokens: maxOutput,
					tools: [{ type: "web_search" }],
					max_tool_calls: maxSearchCalls,
				},
				{ signal },
			);
			record("search", response, reservation);
			signal.throwIfAborted();
			return {
				summary: outputTextOf(response).slice(0, 6_000),
				sources: extractCitations(response),
			};
		},
	};
}
