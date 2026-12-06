// =============================================================================
// index.ts: the server. Every request from your phone arrives here first.
//
// The app runs as a Cloudflare Worker: a small program that Cloudflare starts on
// demand for each request, on servers around the world. No computer of yours
// needs to be on.
//
// Two kinds of requests:
//   - the app itself (index.html, app.js, style.css, icons) → served straight from
//     the public/ folder
//   - /api/... → the "API": small JSON endpoints the app calls to read the day,
//     log a meal, delete one, … They're all handled in handleApi() below.
//
// API overview:
//   GET    /api/day?date=YYYY-MM-DD   everything the screen needs for one day
//   POST   /api/meals                 log a meal from text            { text, date }
//   POST   /api/meals/repeat          log a previous meal again       { id, date }
//   POST   /api/meals/fuel            log the planned ride fuel       { grams, date }
//   POST   /api/meals/restore         undo a delete                   { …meal }
//   PATCH  /api/meals/:id             make a meal smaller/bigger      { scale }
//   DELETE /api/meals/:id             delete a meal
//   GET    /api/settings              read settings
//   PUT    /api/settings              save settings
//   POST   /api/refresh               forget cached intervals.icu data
// =============================================================================

import Anthropic from "@anthropic-ai/sdk";
import { estimateWithClaude, estimateWithCloudflare, FreeAiError, NotFoodError, quickKcal } from "./ai";
import { loadTraining, pushNutrition, type Session, type Training } from "./intervals";
import {
  clearCache, deleteMeal, frequentMeals, getMeal, getSettings, insertMeal, mealsBetween, saveSettings, scaleMeal,
  type Meal, type Settings,
} from "./store";
import { baseTarget, withCatchUp, type DayTarget, type Eaten } from "./targets";
import { addDays, isDate, timeIn, todayIn } from "./util";

/**
 * What Cloudflare gives the Worker ("the environment").
 *  - DB, ASSETS and AI are set up in wrangler.jsonc.
 *  - TIMEZONE, FOOD_REGION and INTERVALS_ATHLETE_ID are plain settings ("vars") in wrangler.jsonc.
 *  - The keys and the passcode are "secrets": stored encrypted at Cloudflare,
 *    set with `wrangler secret put` (setup.sh does that), never written in the code.
 * A `?` means the value may be missing; the app then falls back to demo data or a default.
 */
export interface Env {
  DB: D1Database; // the database
  ASSETS: Fetcher; // the files in public/
  AI?: Ai; // Cloudflare's free AI models (used when there's no Anthropic key)
  TIMEZONE?: string;
  FOOD_REGION?: string;
  INTERVALS_API_KEY?: string;
  INTERVALS_ATHLETE_ID?: string;
  ANTHROPIC_API_KEY?: string;
  APP_TOKEN?: string; // the passcode
}

/** Build a JSON reply. "no-store" stops phones from showing stale cached numbers. */
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/**
 * An error that should reach the app as a message with an HTTP status code
 * (400 = bad request, 401 = passcode needed, 404 = not found, …).
 * Thrown anywhere in handleApi() and turned into a reply at the bottom of this file.
 */
class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Compare the passcode in a way that always takes the same time. A normal `===`
 * stops at the first wrong character, and in theory an attacker could measure that
 * to guess the passcode one character at a time.
 */
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Add up a list of meals into day totals. */
function totals(meals: Meal[]): Eaten {
  return meals.reduce(
    (t, m) => ({ kcal: t.kcal + m.kcal, carbs: t.carbs + m.carbs, protein: t.protein + m.protein, fat: t.fat + m.fat, meals: t.meals + 1 }),
    { kcal: 0, carbs: 0, protein: 0, fat: 0, meals: 0 },
  );
}

/**
 * Gather everything the screen shows for one day: target, what you ate, the meals,
 * the 5-day strip at the top and the one-tap meal buttons.
 */
async function buildDay(env: Env, date: string) {
  const tz = env.TIMEZONE || "Europe/Brussels";
  const today = todayIn(tz);
  const settings = await getSettings(env.DB);

  // The strip always shows yesterday → 3 days ahead.
  const stripStart = addDays(today, -1);
  const stripEnd = addDays(today, 3);

  // Which days of training and meals to load: everything the strip and the chosen
  // day need, plus 4 days before (for the "catch-up" and "recovery" rules) and
  // 1 day after (for "fuel up for tomorrow").
  const lo = addDays(date < stripStart ? date : stripStart, -4);
  const hi = addDays(date > stripEnd ? date : stripEnd, 1);

  // If intervals.icu is down or the key is wrong, keep working without training
  // data and show the problem at the bottom of the screen instead of failing.
  let training: Training;
  let intervalsError: string | null = null;
  try {
    training = await loadTraining(env, lo, hi, today, settings.weightKg ?? 70);
  } catch (e) {
    intervalsError = e instanceof Error ? e.message : String(e);
    training = { sessions: [], weightKg: null, live: false };
  }
  // Weight: your setting wins, then intervals.icu, then 70 kg.
  const weightKg = settings.weightKg ?? training.weightKg ?? 70;

  // Group sessions by date: Map { "2026-12-07" → [run, ride], … }
  const byDate = new Map<string, Session[]>();
  for (const s of training.sessions) byDate.set(s.date, [...(byDate.get(s.date) ?? []), s]);

  const meals = await mealsBetween(env.DB, lo, hi);
  const mealsOn = (d: string) => meals.filter((m) => m.date === d);

  // Today and future days get the catch-up rule, based on the (past) days before.
  // Past days just show what their target was.
  const targetFor = (d: string): DayTarget => {
    const base = baseTarget(d, byDate, settings, weightKg);
    if (d < today) return base;
    const past = [1, 2, 3]
      .map((n) => addDays(d, -n))
      .filter((p) => p < today)
      .map((p) => ({ target: baseTarget(p, byDate, settings, weightKg), eaten: totals(mealsOn(p)) }));
    return withCatchUp(base, past, weightKg);
  };

  const strip = [];
  for (let d = stripStart; d <= stripEnd; d = addDays(d, 1)) {
    const t = targetFor(d);
    const main = [...t.sessions].sort((a, b) => b.kcal - a.kcal)[0]; // the day's biggest session names the day
    strip.push({ date: d, kcal: t.kcal, level: t.level, label: main?.name ?? "Rest", eaten: d <= today ? Math.round(totals(mealsOn(d)).kcal) : null });
  }

  return {
    date,
    today,
    weightKg,
    weightSource: settings.weightKg ? "settings" : training.weightKg ? "intervals.icu" : "default",
    intervals: { live: training.live, error: intervalsError },
    ai: !!(env.ANTHROPIC_API_KEY || env.AI), // `!!` turns "a value or nothing" into true/false
    target: targetFor(date),
    eaten: totals(mealsOn(date)),
    meals: mealsOn(date).sort((a, b) => b.time.localeCompare(a.time) || b.id - a.id), // newest first
    strip,
    quick: await frequentMeals(env.DB, addDays(today, -45)), // one-tap buttons: last 45 days
  };
}

/**
 * After any change to a day's meals, send the new totals to intervals.icu.
 * `ctx.waitUntil` lets this finish in the background after the reply has gone
 * out, so the app doesn't wait for intervals.icu.
 */
async function syncDay(env: Env, ctx: ExecutionContext, date: string) {
  const eaten = totals(await mealsBetween(env.DB, date, date));
  ctx.waitUntil(pushNutrition(env, date, eaten).catch((e) => console.error("intervals.icu write failed", e)));
}

/** Read the JSON body of a request, or answer "Invalid request" if it isn't JSON. */
async function readBody<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "Invalid request");
  }
}

/** Use the date from the request if it's valid, otherwise today. */
function dateParam(v: unknown, env: Env): string {
  return isDate(v) ? v : todayIn(env.TIMEZONE || "Europe/Brussels");
}

/** Route an /api/... request to the right piece of code (see the overview at the top). */
async function handleApi(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  // Passcode check. The app sends it in an "x-app-token" header with every request.
  // If no passcode is configured (local testing), everything is allowed.
  if (env.APP_TOKEN && !sameSecret(request.headers.get("x-app-token") ?? "", env.APP_TOKEN)) {
    throw new HttpError(401, "Passcode needed");
  }
  const path = url.pathname.replace(/\/+$/, ""); // ignore a trailing "/"
  const method = request.method;
  const tz = env.TIMEZONE || "Europe/Brussels";
  // Meals logged for today get the current time; meals added to another day get noon.
  const mealTime = (date: string) => (date === todayIn(tz) ? timeIn(tz) : "12:00");

  // ---- Read one day ----
  if (path === "/api/day" && method === "GET") {
    return json(await buildDay(env, dateParam(url.searchParams.get("date"), env)));
  }

  // ---- Log a meal from text ----
  if (path === "/api/meals" && method === "POST") {
    const body = await readBody<{ text?: string; date?: string }>(request);
    const text = (body.text ?? "").trim().slice(0, 1000); // max 1000 characters
    const date = dateParam(body.date, env);
    if (!text) throw new HttpError(400, "Type what you ate first");

    // A bare number is logged without AI. Anything else goes to Claude if you set an
    // Anthropic key, otherwise to Cloudflare's free AI.
    let estimate = quickKcal(text);
    if (!estimate) {
      const settings = await getSettings(env.DB);
      const weight = settings.weightKg ?? 70;
      const region = env.FOOD_REGION || "Belgium";
      if (env.ANTHROPIC_API_KEY) estimate = await estimateWithClaude(env.ANTHROPIC_API_KEY.trim(), text, weight, region);
      else if (env.AI) estimate = await estimateWithCloudflare(env.AI, text, weight, region);
      else throw new HttpError(503, "AI isn't set up yet. Type a number like 600 to log kcal for now.");
    }

    // The meal's totals are the sum of its items.
    const sum = (k: "kcal" | "carbs_g" | "protein_g" | "fat_g") => Math.round(estimate!.items.reduce((s, i) => s + i[k], 0));
    const meal = await insertMeal(env.DB, {
      date, time: mealTime(date), text, label: estimate.label, items: estimate.items,
      kcal: sum("kcal"), carbs: sum("carbs_g"), protein: sum("protein_g"), fat: sum("fat_g"),
    });
    await syncDay(env, ctx, date);
    // Send back the new meal *and* the updated day, so the app redraws in one go.
    return json({ meal, day: await buildDay(env, date) });
  }

  // ---- Log a previous meal again (one-tap buttons) ----
  if (path === "/api/meals/repeat" && method === "POST") {
    const body = await readBody<{ id?: number; date?: string }>(request);
    const src = await getMeal(env.DB, Number(body.id));
    if (!src) throw new HttpError(404, "Meal not found");
    const date = dateParam(body.date, env);
    const { id: _id, ...rest } = src; // copy everything except the id
    const meal = await insertMeal(env.DB, { ...rest, date, time: mealTime(date) });
    await syncDay(env, ctx, date);
    return json({ meal, day: await buildDay(env, date) });
  }

  // ---- "I ate my ride fuel as planned" ----
  if (path === "/api/meals/fuel" && method === "POST") {
    const body = await readBody<{ date?: string; grams?: number }>(request);
    const date = dateParam(body.date, env);
    const grams = Math.round(Math.min(Math.max(Number(body.grams) || 0, 0), 1500)); // keep between 0 and 1500 g
    if (!grams) throw new HttpError(400, "No fuel planned for that day");
    const meal = await insertMeal(env.DB, {
      date, time: mealTime(date), text: `${grams} g carbs on the bike`, label: "On-bike fuel",
      kcal: grams * 4, carbs: grams, protein: 0, fat: 0,
      items: [{ name: "Gels, bars, drink mix", amount: `${grams} g carbs`, kcal: grams * 4, carbs_g: grams, protein_g: 0, fat_g: 0 }],
    });
    await syncDay(env, ctx, date);
    return json({ meal, day: await buildDay(env, date) });
  }

  // ---- Undo a delete: save the deleted meal again ----
  if (path === "/api/meals/restore" && method === "POST") {
    const m = await readBody<Meal>(request);
    if (!isDate(m.date) || typeof m.kcal !== "number") throw new HttpError(400, "Nothing to restore");
    // Every field is checked/converted rather than trusted as-is.
    const meal = await insertMeal(env.DB, {
      date: m.date, time: String(m.time).slice(0, 5), text: String(m.text), label: String(m.label),
      kcal: m.kcal, carbs: Number(m.carbs) || 0, protein: Number(m.protein) || 0, fat: Number(m.fat) || 0,
      items: Array.isArray(m.items) ? m.items : [],
    });
    await syncDay(env, ctx, meal.date);
    return json({ meal, day: await buildDay(env, meal.date) });
  }

  // ---- One specific meal: /api/meals/123 ----
  const one = path.match(/^\/api\/meals\/(\d+)$/); // one[1] is the id
  if (one && method === "PATCH") {
    const body = await readBody<{ scale?: number }>(request);
    const factor = Number(body.scale);
    if (!(factor > 0.1 && factor < 5)) throw new HttpError(400, "Invalid portion");
    const meal = await scaleMeal(env.DB, Number(one[1]), factor);
    if (!meal) throw new HttpError(404, "Meal not found");
    await syncDay(env, ctx, meal.date);
    return json({ meal, day: await buildDay(env, meal.date) });
  }
  if (one && method === "DELETE") {
    const meal = await deleteMeal(env.DB, Number(one[1]));
    if (!meal) throw new HttpError(404, "Meal not found");
    await syncDay(env, ctx, meal.date);
    return json({ meal, day: await buildDay(env, meal.date) });
  }

  // ---- Settings ----
  if (path === "/api/settings" && method === "GET") return json(await getSettings(env.DB));
  if (path === "/api/settings" && method === "PUT") {
    return json(await saveSettings(env.DB, await readBody<Partial<Settings>>(request)));
  }

  // ---- Refresh training data ----
  if (path === "/api/refresh" && method === "POST") {
    await clearCache(env.DB);
    return json({ ok: true });
  }

  throw new HttpError(404, "Not found");
}

/**
 * The Worker's entry point: Cloudflare calls `fetch` once for every request.
 * Errors are caught here and turned into a short JSON message the app can show,
 * from most specific to most general.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request); // the app's own files
    try {
      return await handleApi(request, env, ctx, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e instanceof NotFoodError) return json({ error: e.message }, 422);
      if (e instanceof FreeAiError) return json({ error: e.message }, 503);
      if (e instanceof Anthropic.AuthenticationError) return json({ error: "The Anthropic API key is wrong or revoked." }, 502);
      if (e instanceof Anthropic.RateLimitError) return json({ error: "Too many requests to the AI right now. Try again in a minute." }, 503);
      if (e instanceof Anthropic.APIError) return json({ error: `AI error (${e.status}). Try again.` }, 502);
      console.error(e); // visible in the Cloudflare dashboard → Workers → fuel → Logs
      return json({ error: e instanceof Error ? e.message : "Something went wrong" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
