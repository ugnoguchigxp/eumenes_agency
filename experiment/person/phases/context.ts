// Serialize the two groups once. A block break at a comma is legal JSON
// whitespace. Other providers still receive a single compact JSON object.
export function backgroundPrompt(
	reference: Record<string, unknown>,
	current: Record<string, unknown>,
) {
	const head = JSON.stringify(reference);
	const tail = JSON.stringify(current);
	if (head === "{}") return { prompt: tail };
	if (tail === "{}") return { prompt: head };
	const prefix = head.slice(0, -1) + ",";
	return {
		prompt: prefix + tail.slice(1),
		// Avoid a separate block just to cache a few empty lists.
		...(prefix.length >= 256 ? { cachePromptPrefix: prefix } : {}),
	};
}
