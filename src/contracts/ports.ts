import { z } from "zod";

/** Serialize with the package's schema implementation; hosts may use a different Zod release. */
export const llmOutputJsonSchema = <T>(schema: z.ZodType<T>) =>
	z.toJSONSchema(schema);

export type LlmPurpose = "update" | "select" | "respond" | "think";

export interface LlmRequest<T> {
	/** Exact dependencies captured for this call. Host validation only; never add to model messages. */
	readonly input?: import("./memory.ts").InputContext;
	readonly purpose: LlmPurpose;
	readonly system: string;
	readonly prompt: string;
	readonly schema: z.ZodType<T>;
	readonly maxOutputTokens: number;
}

export interface LlmResult<T> {
	readonly value: T;
	readonly model: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly latencyMs: number;
}

/**
 * One stateless structured call. Each call is a fresh context. The runtime revalidates
 * returned values. Adapters must honor AbortSignal and account actual provider usage;
 * abandoning a canceled promise cannot force an external provider to stop computing.
 */
export interface LlmPort {
	complete<T>(
		request: LlmRequest<T>,
		signal: AbortSignal,
	): Promise<LlmResult<T>>;
}

// ------------------------------------------------------------------ normal reply

/** One tool call the model asked for, as the host runs it (arguments: a JSON string). */
export interface ReplyToolCall {
	/** Unique in the reply's conversation; reusing an executed call ID is invalid output. */
	readonly id: string;
	readonly name: string;
	readonly arguments: string;
}

/** Validate and copy provider output before using it as tool calls or history. */
export const reportRefSchema = z.strictObject({
	requestId: z.string().min(1),
	resultRef: z.string().min(1),
	resultRevision: z.string().min(1),
});
export type ReportRef = z.infer<typeof reportRefSchema>;
export const replyResultSchema = z.object({
	reportRefs: z.array(reportRefSchema).max(16).optional(),
	text: z.string(),
	toolCalls: z.array(
		z.object({
			id: z.string().min(1),
			name: z.string().min(1),
			arguments: z.string(),
		}),
	),
});

/** A message of the reply conversation (OpenAI chat shape). */
export interface ReplyMessage {
	readonly role: "system" | "user" | "assistant" | "tool";
	readonly content: string;
	/** assistant: the tool calls made in this turn. */
	readonly tool_calls?: readonly {
		readonly id: string;
		readonly type: "function";
		readonly function: { readonly name: string; readonly arguments: string };
	}[];
	/** tool: the id of the call this message answers. */
	readonly tool_call_id?: string;
}

/** A tool the host offers to the reply; `parameters` is a JSON Schema object. */
export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

/**
 * One streaming chat call of the normal reply. The host chooses the provider; the package
 * never does. `onDelta` receives the text as it is produced (it may be called zero times
 * when the port does not stream: the returned `text` is then used).
 */
export interface ReplyPort {
	complete(
		request: {
			readonly messages: readonly ReplyMessage[];
			readonly tools: readonly ToolDefinition[];
		},
		onDelta: (text: string) => void,
		signal: AbortSignal,
	): Promise<{
		text: string;
		toolCalls: ReplyToolCall[];
		reportRefs?: ReportRef[];
		deferred?: true;
	}>;
}

/** The host's tools for the reply: definitions plus execution. */
export interface ToolPort {
	/** Only results visible in this reply may be attached to a terminal report. */
	readonly pendingReports?: readonly ReportRef[];
	/** Compose the report text from the current saved results before emitting a terminal reply. */
	readonly formatReports?: (refs: readonly ReportRef[], text: string) => string;
	/** Stop before another model/tool call or adoption if the supplied evidence was withdrawn. */
	readonly assertCurrent?: () => void;
	readonly tools: readonly ToolDefinition[];
	/** `end: true` ends the reply after this call (no further chat call). */
	call(
		call: ReplyToolCall,
		signal: AbortSignal,
	): Promise<{ content: string; end?: boolean; refs?: readonly string[] }>;
}
