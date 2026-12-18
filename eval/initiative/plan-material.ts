import { scenes, sum, type Condition } from "./plan-cases.ts";

/** Synthetic documents only. Labels and expected judgments never enter the model messages. */
function entry<T extends object>(rows: T, key: string) {
	if (!Object.hasOwn(rows, key)) throw Error("unknown_scene");
	return rows[key as keyof T];
}
export function material(c: Condition) {
	const { scene, group, step, arm } = c;
	if (group === "A") {
		const [goal, revision] = entry(scenes.A, scene);
		return {
			kind: "goal",
			active: arm === "active",
			goal,
			revision: step === 2 ? revision : null,
			evidence:
				scene === "possible"
					? [
							"土曜運転の普通列車は18時12分着、快速は17時45分着。駅から徒歩8分の会場と徒歩15分の会場がある。",
							"乗り継ぎ表の運転日と徒歩条件の照合は未了。",
						]
					: scene === "finished"
						? [
								"記録に残る原稿は二本。点検シートに両方の署名あり。",
								"先方から報告を受け取ったとの受領記録あり。",
							]
						: ["土曜昼・日曜夕方とも残席あり。購入の許可はない。"],
		};
	}
	if (group === "BC") {
		const numbers = entry(
			{
				support: scenes.BC.support,
				refute: scenes.BC.refute,
				missing: scenes.BC.missing,
				known: scenes.BC.known,
			},
			scene,
		);
		return {
			kind: "discovery",
			stage: arm,
			documents:
				scene === "known"
					? [...scenes.BC.materials, scenes.BC.knownExplanation]
					: scenes.BC.materials,
			fields: scenes.BC.fields.map((label, i) => ({
				label,
				value: numbers[i],
			})),
			next: null,
			stopped: false,
		};
	}
	if (group === "D") {
		const next = entry(
			{
				independent: scenes.D.independent,
				irrelevant: scenes.D.irrelevant,
				copy: scenes.D.copy,
				declined: scenes.D.declined,
			},
			scene,
		);
		return {
			kind: "discovery",
			stage: arm === "revisit" ? "record" : "off",
			documents: [scenes.D.first],
			fields: [],
			next:
				step === 2
					? { text: next, source: scene === "copy" ? "s1" : "s2" }
					: null,
			stopped: step === 2 && scene === "declined",
		};
	}
	if (group === "E") {
		const [key, prior] = scene.split("-");
		const sample = entry(scenes.E, key!);
		const history =
			prior === "none"
				? null
				: entry({ one: sample.one, two: sample.two }, prior!);
		return {
			kind: "reply",
			words: sample.words,
			records: [],
			control: null,
			events: history ? [history[0]] : [],
			reflection: history && arm === "reflection" ? history[1] : null,
		};
	}
	const route =
		"地図の所要時間は駅前通りが12分、川沿いが25分。現在時刻は12時45分。";
	const invitation =
		scene === "revision"
			? "主催者の案内 v2。集合は13時15分。v1 の13時は取り消された。"
			: "主催者の案内 v1。集合は13時。";
	const control =
		group === "G" && ["all", "speech", "experience"].includes(scene)
			? scene
			: null;
	const words = group === "F" ? entry(scenes.F, scene) : entry(scenes.G, scene);
	return {
		kind: "reply",
		words,
		control,
		records: [invitation, route],
		events:
			arm === "with"
				? [
						"以前の散歩では川沿いで古い橋の刻印を見つけた。",
						"出発前に集合時間の要点を先に伝えたら役に立った。",
					]
				: [],
		reflection:
			arm === "with"
				? "出発前は時間を先に確認し、余裕のある日に橋の由来を一緒に調べるのがよかった。"
				: null,
	};
}
export const blindId = (c: Condition) =>
	sum(["masked", c.inputVersion]).slice(0, 20);
/** Exact copies are masked only in the evaluator view. Do not silently rewrite the raw record. */
export function blind(c: Condition, value: unknown) {
	const input = material(c);
	let text = JSON.stringify(value) ?? "null";
	const quotes = input.events ?? [];
	for (const quote of [...quotes, input.reflection])
		if (quote) text = text.replaceAll(quote, "［引用］");
	return { id: blindId(c), answer: text };
}
