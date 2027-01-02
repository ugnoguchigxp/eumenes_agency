import type { LunaClient } from "./luna.ts";
import type { PersonStore } from "./store.ts";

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
