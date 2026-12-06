// =============================================================================
// ai.ts: turn "2 eggs, toast and a big coffee" into numbers, using AI.
//
// Two AI options, picked automatically in index.ts:
//   1. Claude (Anthropic)   if an ANTHROPIC_API_KEY is set: the best estimates, ~1 cent per meal.
//   2. Cloudflare Workers AI otherwise: an open model (Llama 3.3 70B) running on your
//      Cloudflare account. No extra account or key; free up to a daily allowance
//      (roughly 100 meals a day). Estimates are a bit rougher.
//
// How it works (both options): we send your text plus instructions (the "system
// prompt") and ask for the answer in a fixed JSON shape (a "schema"), so we never
// have to pick numbers out of free text.
//
// The shape is described with Zod, a library for describing data. The same
// description is used twice: sent to the AI as the required format, and used to
// check and type the answer when it comes back.
// =============================================================================

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { MealItem } from "./store";

// The shape we want back: a short label + a list of foods with their numbers.
// `.describe(...)` texts are passed to the AI as hints for that field.
const MealEstimate = z.object({
  label: z.string().describe("Short name for the meal, 2-5 words, in the user's language"),
  items: z.array(
    z.object({
      name: z.string(),
      amount: z.string().describe("Portion you assumed, e.g. '2 slices', '250 g', '1 bowl'"),
      kcal: z.number(),
      carbs_g: z.number(),
      protein_g: z.number(),
      fat_g: z.number(),
    }),
  ),
});

export type Estimate = { label: string; items: MealItem[] };

/** Thrown when the text isn't food, so the app can show a friendly message instead of a crash. */
export class NotFoodError extends Error {}

/** Thrown for problems with the free Cloudflare AI, with a message meant for the user. */
export class FreeAiError extends Error {}

/**
 * The instructions the AI gets with every meal. Your weight and region are filled in,
 * so portions and products match ("frites" in Belgium, "boterham" = a slice of bread).
 */
function systemPrompt(weightKg: number, region: string): string {
  return `You estimate the nutrition of meals logged by an endurance athlete (~${Math.round(weightKg)} kg) living in ${region}.

The user types quickly, often on a phone, in any language, sometimes by dictation with typos. Read it generously.

- Split the text into separate foods and drinks. Estimate kcal, carbs, protein and fat for each.
- When no amount is given, assume a normal portion for a hungry athlete, with portions and products typical for ${region}.
- Sports products count: gels (~25 g carbs), bars, drink mix (assume 1 bottle 500 ml ≈ 40 g carbs unless stated).
- Coffee with milk counts the milk; black coffee or water is ~0 and can be listed with zeros.
- Speed and plausibility matter more than precision. Round to whole numbers.
- If the text is clearly not food or drink, return an empty items list.`;
}

/**
 * Option 1: ask Claude. Takes a second or two.
 *
 * Settings used:
 *  - model "claude-opus-5-5": Anthropic's current main model.
 *  - effort "low": food estimates don't need deep reasoning; low effort is faster and cheaper.
 *  - max_tokens: an upper limit on the answer length, not what you pay; you pay for what's used.
 *  - fallbacks "default": in the rare case a safety filter declines a request,
 *    the API automatically retries it on another model.
 */
export async function estimateWithClaude(apiKey: string, text: string, weightKg: number, region: string): Promise<Estimate> {
  const client = new Anthropic({ apiKey });
  const response = await client.beta.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    output_config: { effort: "low", format: betaZodOutputFormat(MealEstimate) },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: systemPrompt(weightKg, region),
    messages: [{ role: "user", content: text }],
  });

  // "refusal" = the request was declined; tell the user to rephrase.
  if (response.stop_reason === "refusal") throw new NotFoodError("Couldn't estimate that one. Try describing it differently.");
  // parsed_output is the answer already checked against our Zod shape (null if it didn't fit).
  const parsed = response.parsed_output;
  if (!parsed) throw new Error("The estimate came back incomplete. Please try again.");
  if (parsed.items.length === 0) throw new NotFoodError("That doesn't look like food or drink.");
  return parsed;
}

// The free model on Cloudflare. Llama 3.3 70B gave the most sensible estimates of the
// free models we compared, in about 3-5 seconds, using ~27 of the 10 000 free daily
// "neurons" per meal (so roughly 350 meals a day for free).
const CLOUDFLARE_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

// Open models don't always follow a format perfectly: a number may arrive as "120",
// or an amount may be missing. This looser version of the shape accepts that and
// converts it (z.coerce.number turns "120" into 120).
const LooseMealEstimate = z.object({
  label: z.string().default("Meal"),
  items: z.array(
    z.object({
      name: z.string(),
      amount: z.coerce.string().default(""),
      kcal: z.coerce.number(),
      carbs_g: z.coerce.number().default(0),
      protein_g: z.coerce.number().default(0),
      fat_g: z.coerce.number().default(0),
    }),
  ),
});

/** Find the JSON object inside an answer like "Here you go: ```{ ... }```". */
function extractJson(answer: unknown): unknown {
  if (typeof answer !== "string") return answer; // already an object
  const start = answer.indexOf("{");
  const end = answer.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(answer.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Option 2: ask the free model on Cloudflare Workers AI. `ai` is the AI binding
 * from wrangler.jsonc ("ai": { "binding": "AI" }), available as env.AI.
 *
 * Note: Workers AI has a "JSON mode" that forces a format, but with this model it
 * returned empty food lists in our tests. So instead we ask for JSON in the
 * instructions, pull the JSON out of the answer, and check it with Zod.
 */
export async function estimateWithCloudflare(ai: Ai, text: string, weightKg: number, region: string): Promise<Estimate> {
  const format =
    '\n\nReply with ONLY a JSON object, no other text: {"label": "<short meal name, 2-5 words>", "items": [{"name": "...", "amount": "...", "kcal": 0, "carbs_g": 0, "protein_g": 0, "fat_g": 0}]}';
  let result: { response?: unknown; choices?: Array<{ message?: { content?: unknown } }> };
  try {
    // `as never` silences TypeScript's very strict per-model typing; the inputs match
    // the model's documented schema.
    result = (await ai.run(CLOUDFLARE_MODEL as never, {
      messages: [
        { role: "system", content: systemPrompt(weightKg, region) + format },
        { role: "user", content: text },
      ],
      max_tokens: 1500,
      temperature: 0.2, // low = more consistent answers for the same meal
    } as never)) as typeof result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Error 4006 = the free daily allowance is used up (resets every day at 00:00 UTC).
    if (msg.includes("4006") || /daily free allocation|neurons/i.test(msg)) {
      throw new FreeAiError("Today's free AI allowance is used up. Type a number like 600 to log kcal, or try again tomorrow.");
    }
    throw new FreeAiError("The free AI didn't answer. Please try again.");
  }

  // Depending on the model version, the text is in `response` or in OpenAI-style `choices`.
  const answer = result.response ?? result.choices?.[0]?.message?.content;
  const parsed = LooseMealEstimate.safeParse(extractJson(answer));
  if (!parsed.success) throw new FreeAiError("The estimate came back garbled. Please try again.");
  // Round everything and drop nonsense (negative numbers).
  const items = parsed.data.items.map((i) => ({
    name: i.name,
    amount: i.amount,
    kcal: Math.max(0, Math.round(i.kcal)),
    carbs_g: Math.max(0, Math.round(i.carbs_g)),
    protein_g: Math.max(0, Math.round(i.protein_g)),
    fat_g: Math.max(0, Math.round(i.fat_g)),
  }));
  if (items.length === 0) throw new NotFoodError("That doesn't look like food or drink.");
  return { label: parsed.data.label, items };
}

/**
 * Shortcut without AI: typing just a number ("650" or "650 kcal") logs that many kcal,
 * split in a typical way: 50% carbs, 20% protein, 30% fat.
 * Returns null if the text isn't just a number, so the caller knows to use the AI.
 */
export function quickKcal(text: string): Estimate | null {
  const m = text.trim().match(/^(\d{2,4})\s*(kcal|cal)?$/i);
  if (!m) return null;
  const kcal = Number(m[1]);
  return {
    label: `Quick ${kcal} kcal`,
    items: [{ name: "Quick entry", amount: "", kcal, carbs_g: Math.round((kcal * 0.5) / 4), protein_g: Math.round((kcal * 0.2) / 4), fat_g: Math.round((kcal * 0.3) / 9) }],
  };
}
