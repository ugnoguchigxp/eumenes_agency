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
import { openaiUsage, usageUsd } from "../../standalone/usage.ts";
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
			`budget_exceeded: $${spentUsd.toFixed(4)} >= $${limitUsd.toFixed(2)}`,
		);
		this.name = "BudgetExceededError";
		this.spentUsd = spentUsd;
		this.limitUsd = limitUsd;
	}
}

export type ToolContinuationItem = ResponseInputItem;

export interface ToolTurnRequest {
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

function computeUsd(r: Response): {
	readonly usd: number;
	readonly row: Omit<UsageRow, "at" | "layer">;
} {
	if (!r.usage) {
		return {
			usd: 0,
			row: {
				model: r.model,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				reasoningTokens: null,
				usd: 0,
				requestId: r.id,
			},
		};
	}
	const u = openaiUsage(r.model, r.usage, r.id);
	let usd = 0;
	try {
		usd = usageUsd(u);
	} catch {
		usd = 0;
	}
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
	const apiKey = apiKeyFromEnvironment("openai");
	if (!input.client && !apiKey) {
		throw new Error(
			"OPEN_AI_API_KEY (or OPENAI_API_KEY) is not set in the environment.",
		);
	}
	const client =
		input.client ??
		new OpenAI({
			apiKey,
			maxRetries: 1,
			timeout: 90_000,
		});

	const assertBudget = () => {
		if (input.maxUsd <= 0) return;
		const spent = input.store.spentUsd();
		if (spent >= input.maxUsd) {
			throw new BudgetExceededError(spent, input.maxUsd);
		}
	};

	const record = (layer: UsageLayer, r: Response): number => {
		const { usd, row } = computeUsd(r);
		input.store.appendUsage({ at: Date.now(), layer, ...row });
		return usd;
	};

	return {
		async completeTools(req, signal) {
			assertBudget();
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
			const usd = record(req.layer, response);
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
			assertBudget();
			const maxOutput = Math.min(
				16_000,
				(req.maxOutputTokens ?? 900) + headroomFor(req.effort),
			);
			const response = await client.responses.create(
				{
					model: input.model,
					instructions: req.instructions,
					input: req.prompt,
					store: false,
					service_tier: "default",
					reasoning: { effort: req.effort },
					max_output_tokens: maxOutput,
					text: { format: zodTextFormat(req.schema, req.schemaName) },
				},
				{ signal },
			);
			const usd = record(req.layer, response);
			signal.throwIfAborted();
			const text = outputTextOf(response);
			const parsed = req.schema.safeParse(JSON.parse(text));
			if (!parsed.success) {
				throw new Error(`structured_output_invalid: ${req.schemaName}`);
			}
			return { value: parsed.data, usd };
		},

		async webSearch(query, signal) {
			assertBudget();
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
					max_output_tokens: 2_500 + headroomFor("low"),
					tools: [{ type: "web_search" }],
					max_tool_calls: 3,
				},
				{ signal },
			);
			record("search", response);
			signal.throwIfAborted();
			return {
				summary: outputTextOf(response).slice(0, 6_000),
				sources: extractCitations(response),
			};
		},
	};
}
