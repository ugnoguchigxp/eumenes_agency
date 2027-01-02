import type { LunaClient } from "./luna.ts";
import type { PersonStore } from "./store.ts";
import { apiKeyFromEnvironment } from "../../standalone/api-keys.ts";

// CLI startup only. Overlap the handshake with store initialization and the
// SDK import. Never bypass a custom route or issue a warm-up model request.
export function preconnectPerson(
	model: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
	connect = fetch.preconnect,
) {
	if (
		model !== "claude-haiku-5-5" ||
		!connect ||
		!apiKeyFromEnvironment("anthropic", env) ||
		env.ANTHROPIC_BASE_URL ||
		["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].some(
			(key) => env[key] || env[key.toLowerCase()],
		)
	)
		return;
	try {
		connect("https://api.anthropic.com");
	} catch {
		// The normal SDK request owns error handling and budget enforcement.
	}
}

export async function createPersonClient(input: {
	readonly model: string;
	readonly store: PersonStore;
	readonly maxUsd: number;
	readonly today: () => string;
	readonly summaryEnabled?: boolean;
}): Promise<LunaClient> {
	if (input.model === "claude-haiku-5-5")
		return (await import("./haiku.ts")).createHaikuClient(input);
	if (input.model === "gpt-6-luna")
		return (await import("./luna.ts")).createLunaClient(input);
	throw new Error("unsupported_person_model");
}
