// =============================================================================
// intervals.ts: talking to intervals.icu.
//
// Reads: your planned workouts ("events"), your finished activities, and your weight.
// Writes: each day's eaten kcal/carbs/protein/fat into intervals.icu "wellness",
//         so they show up on your charts there.
//
// Garmin isn't contacted directly: Garmin already syncs your activities to
// intervals.icu, so we get them from there.
//
// Everything from intervals.icu is turned into one simple shape, `Session`, so the
// target calculation (targets.ts) doesn't care whether a session is planned or done.
//
// API documentation: https://intervals.icu/api/v1/docs
// =============================================================================

import type { Env } from "./index";
import { cached } from "./store";
import { addDays, clamp } from "./util";

/** One training session, planned or done, in the format the rest of the app uses. */
export interface Session {
  date: string;
  name: string;
  type: string; // intervals.icu sport type: "Ride", "Run", "WeightTraining", …
  minutes: number;
  kcal: number; // energy burned (measured if done, estimated if planned)
  intensity: number | null; // 0.65 = ridden at 65% of FTP on average; null if unknown
  source: "done" | "planned";
  carbsPerHour: number | null; // from your coach's note, e.g. "70-90g glucide /heure" → 80
  eventId?: number; // id of the planned workout (planned sessions only)
  pairedEventId?: number | null; // which planned workout this activity fulfilled (done sessions only)
}

/** What loadTraining() hands back. */
export interface Training {
  sessions: Session[];
  weightKg: number | null; // weight from your intervals.icu profile, if set
  live: boolean; // false = demo data, because no API key is configured yet
}

const BASE = "https://intervals.icu/api/v1";

// Rough calories burned per hour at a moderate effort for a 70 kg athlete.
// Only used when intervals.icu has neither measured calories nor power data (kJ).
// `Record<string, number>` = an object whose keys are text and values are numbers.
const KCAL_PER_HOUR: Record<string, number> = {
  Ride: 600, VirtualRide: 650, GravelRide: 600, MountainBikeRide: 600, EBikeRide: 250,
  Run: 800, VirtualRun: 800, TrailRun: 800,
  Swim: 500, OpenWaterSwim: 550,
  WeightTraining: 300, Workout: 300, Yoga: 150, Pilates: 200,
  Walk: 250, Hike: 350, NordicSki: 700, Rowing: 600,
};
const RIDE_TYPES = new Set(["Ride", "VirtualRide", "GravelRide", "MountainBikeRide"]);
// Walks are part of everyday life (the "activity" setting covers them), not training,
// so they're skipped to avoid counting them twice.
const IGNORED_TYPES = new Set(["Walk"]);

/** Group similar sports together: a planned "Ride" is fulfilled by a "GravelRide" too. */
export function family(type: string): string {
  if (RIDE_TYPES.has(type)) return "ride";
  if (type.includes("Run")) return "run";
  if (type.includes("Swim")) return "swim";
  if (type === "WeightTraining" || type === "Workout") return "strength";
  return type;
}

/**
 * Guess calories for a session from its sport, duration and intensity.
 * Scaled by body weight (heavier = more energy) and by intensity relative to an
 * easy 70% effort, limited to between 0.6× and 1.4× so a weird value can't explode.
 */
export function estimateKcal(type: string, minutes: number, intensity: number | null, weightKg: number): number {
  const perHour = KCAL_PER_HOUR[type] ?? 400; // `??` = "if missing, use 400"
  const effort = intensity ? clamp(intensity / 0.7, 0.6, 1.4) : 1;
  return perHour * (minutes / 60) * (weightKg / 70) * effort;
}

/**
 * Find "how many grams of carbs per hour" in a workout description written by a coach.
 * Understands English, French and Dutch phrasings such as:
 *   "70-90g glucide /heure"   → 80 (middle of the range)
 *   "~60g de glucides par heure" → 60
 *   "80 g carbs/h"            → 80
 * Returns null if nothing sensible (20–150 g/h) is found.
 *
 * The regular expression, piece by piece:
 *   (\d{2,3})                         a 2- or 3-digit number          → group 1
 *   (?:(?:-|–|à|to)\s*(\d{2,3}))?     optionally "-90", "à 90", "to 90" → group 2
 *   \s*g                              then "g"
 *   [^\n\d]{0,40}?                    up to 40 characters of words, same line, no digits
 *   (?:\/\s*h\b|…|par\s+heure|…)      then some way of saying "per hour"
 */
export function parseCarbsPerHour(text: string | null | undefined): number | null {
  if (!text) return null;
  const re = /(\d{2,3})\s*(?:(?:-|–|à|to)\s*(\d{2,3}))?\s*g[^\n\d]{0,40}?(?:\/\s*h\b|\/\s*hr|\/\s*heure|par\s+heure|per\s+hour|per\s+uur|\/\s*uur|an hour|une heure)/i;
  const m = text.match(re);
  if (!m) return null;
  const lo = Number(m[1]);
  const hi = m[2] ? Number(m[2]) : lo;
  const avg = Math.round((lo + hi) / 2);
  return avg >= 20 && avg <= 150 ? avg : null;
}

/**
 * Make one request to the intervals.icu API and return the JSON answer.
 *
 * Login works with "Basic" authentication: the literal user name "API_KEY" and your
 * key as the password, base64-encoded (that's what btoa does).
 * Athlete "0" means "whoever owns this API key", so it works without knowing your id.
 */
async function api<T>(env: Env, path: string, init?: RequestInit): Promise<T> {
  const athlete = env.INTERVALS_ATHLETE_ID || "0";
  const res = await fetch(`${BASE}/athlete/${athlete}${path}`, {
    ...init,
    headers: {
      Authorization: "Basic " + btoa("API_KEY:" + (env.INTERVALS_API_KEY ?? "").trim()), // trim: ignore stray spaces from pasting
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`intervals.icu answered ${res.status} for ${path.split("?")[0] || "/"}`);
  return (await res.json()) as T;
}

// The parts of intervals.icu's answers that we use. Their real answers contain far
// more fields; TypeScript only needs to know about the ones we read.

/** A calendar entry (planned workout, note, race, …). */
interface IcuEvent {
  id: number;
  category: string; // "WORKOUT", "NOTE", "RACE_A", …
  type: string | null;
  name: string | null;
  start_date_local: string; // "2026-12-13T00:00:00"
  moving_time?: number | null; // seconds
  joules?: number | null; // planned mechanical work (rides with a power target)
  icu_intensity?: number | null; // 67.4 = 67.4% of FTP
  description?: string | null; // the coach's text
}

/** A finished activity (synced from Garmin, Wahoo, Strava, …). */
interface IcuActivity {
  id: string;
  type?: string;
  name?: string;
  start_date_local: string;
  moving_time?: number; // seconds
  calories?: number | null; // from your device
  icu_joules?: number | null; // measured mechanical work (power meter)
  icu_intensity?: number | null;
  paired_event_id?: number | null; // the planned workout it was matched to, if any
}

/** Turn a planned workout into a Session (or null if it isn't a usable workout). */
function fromEvent(e: IcuEvent, weightKg: number): Session | null {
  if (e.category !== "WORKOUT" || !e.type || IGNORED_TYPES.has(e.type)) return null;
  // Strength sessions often have no duration set; assume one hour.
  const minutes = (e.moving_time ?? 0) / 60 || (e.type === "WeightTraining" ? 60 : 0);
  if (minutes <= 0) return null;
  const intensity = e.icu_intensity ? e.icu_intensity / 100 : null;
  // On a bike, mechanical work in kJ ≈ calories burned in kcal. (Your body is about
  // 24% efficient, and 1 kcal = 4.18 kJ; these two roughly cancel out.)
  const kcal = RIDE_TYPES.has(e.type) && e.joules ? e.joules / 1000 : estimateKcal(e.type, minutes, intensity, weightKg);
  return {
    date: e.start_date_local.slice(0, 10),
    name: e.name || e.type,
    type: e.type,
    minutes: Math.round(minutes),
    kcal: Math.round(kcal),
    intensity,
    source: "planned",
    carbsPerHour: parseCarbsPerHour(e.description),
    eventId: e.id,
  };
}

/** Turn a finished activity into a Session. Prefers measured calories, then kJ, then a guess. */
function fromActivity(a: IcuActivity, weightKg: number): Session | null {
  // Activities without a type are placeholders (e.g. Strava-only activities the API can't share).
  if (!a.type || IGNORED_TYPES.has(a.type) || !a.moving_time) return null;
  const minutes = a.moving_time / 60;
  const intensity = a.icu_intensity ? a.icu_intensity / 100 : null;
  const kcal =
    a.calories ??
    (RIDE_TYPES.has(a.type) && a.icu_joules ? a.icu_joules / 1000 : estimateKcal(a.type, minutes, intensity, weightKg));
  return {
    date: a.start_date_local.slice(0, 10),
    name: a.name || a.type,
    type: a.type,
    minutes: Math.round(minutes),
    kcal: Math.round(kcal),
    intensity,
    source: "done",
    carbsPerHour: null,
    pairedEventId: a.paired_event_id ?? null,
  };
}

/**
 * Combine what you did with what's planned, so nothing is counted twice:
 *   - past days:  only what you actually did (the plan doesn't matter any more)
 *   - today:      what you did, plus planned sessions you haven't done yet
 *   - future:     the plan
 *
 * A planned session counts as "done" today if an activity was paired with it in
 * intervals.icu, or if you did the same kind of sport for at least half the planned time.
 */
export function mergeDays(done: Session[], planned: Session[], today: string): Session[] {
  const out = done.filter((s) => s.date <= today);
  for (const p of planned) {
    if (p.date < today) continue;
    if (p.date === today) {
      const matched = out.some(
        (d) =>
          d.date === p.date &&
          (d.pairedEventId === p.eventId || (family(d.type) === family(p.type) && d.minutes >= p.minutes * 0.5)),
      );
      if (matched) continue;
    }
    out.push(p);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Fetch everything the targets need for the days from `oldest` to `newest`.
 *
 * The three requests run at the same time (Promise.all) instead of one after the
 * other, so the wait is as long as the slowest one, not all three added up.
 * Each answer is cached: workouts and activities for 10 minutes, your profile for 6 hours.
 *
 * Without an API key, it returns a made-up demo week so the app is still usable.
 */
export async function loadTraining(env: Env, oldest: string, newest: string, today: string, fallbackWeight: number): Promise<Training> {
  if (!env.INTERVALS_API_KEY) return demoTraining(oldest, newest, today);

  const db = env.DB;
  const [athlete, events, activities] = await Promise.all([
    cached(db, "athlete", 6 * 3600, () => api<{ icu_weight?: number | null }>(env, "")),
    cached(db, `events:${oldest}:${newest}`, 600, () =>
      api<IcuEvent[]>(env, `/events?oldest=${oldest}&newest=${newest}&category=WORKOUT`),
    ),
    cached(db, `activities:${oldest}:${newest}`, 600, () =>
      api<IcuActivity[]>(env, `/activities?oldest=${oldest}&newest=${newest}T23:59:59`),
    ),
  ]);
  const weightKg = athlete.icu_weight || null;
  const w = weightKg ?? fallbackWeight;
  // .filter((s): s is Session => !!s) drops the nulls and tells TypeScript the list now only holds Sessions.
  const done = activities.map((a) => fromActivity(a, w)).filter((s): s is Session => !!s);
  const planned = events.map((e) => fromEvent(e, w)).filter((s): s is Session => !!s);
  return { sessions: mergeDays(done, planned, today), weightKg, live: true };
}

/**
 * Write a day's totals into intervals.icu wellness (fields kcalConsumed,
 * carbohydrates, protein, fatTotal), so you see your eating next to your training there.
 * PUT on /wellness/<date> creates or updates that day's record.
 */
export async function pushNutrition(env: Env, date: string, totals: { kcal: number; carbs: number; protein: number; fat: number; meals: number }) {
  if (!env.INTERVALS_API_KEY) return;
  // No meals left that day (e.g. you deleted the last one): clear the fields
  // (null) instead of writing 0, so intervals.icu doesn't show a 0-kcal day.
  const value = (n: number) => (totals.meals === 0 ? null : Math.round(n));
  await api(env, `/wellness/${date}`, {
    method: "PUT",
    body: JSON.stringify({
      id: date,
      kcalConsumed: value(totals.kcal),
      carbohydrates: value(totals.carbs),
      protein: value(totals.protein),
      fatTotal: value(totals.fat),
    }),
  });
}

/**
 * A made-up training week, used before intervals.icu is connected.
 * Each entry is [day offset from today, session]; the pattern repeats every 7 days.
 */
function demoTraining(oldest: string, newest: string, today: string): Training {
  const plan: Array<[number, Omit<Session, "date" | "source">]> = [
    [-3, { name: "Endurance ride", type: "Ride", minutes: 150, kcal: 2100, intensity: 0.71, carbsPerHour: null }],
    [-1, { name: "Long ride", type: "Ride", minutes: 180, kcal: 2400, intensity: 0.68, carbsPerHour: null }],
    [0, { name: "Strength", type: "WeightTraining", minutes: 60, kcal: 300, intensity: null, carbsPerHour: null }],
    [1, { name: "Z2 2h", type: "Ride", minutes: 120, kcal: 1700, intensity: 0.65, carbsPerHour: 60 }],
    [2, { name: "Intervals 3x[1+4]", type: "Ride", minutes: 125, kcal: 2126, intensity: 0.82, carbsPerHour: 60 }],
    [4, { name: "Z2 3h30", type: "Ride", minutes: 210, kcal: 3106, intensity: 0.67, carbsPerHour: 80 }],
  ];
  const sessions: Session[] = [];
  for (let d = oldest; d <= newest; d = addDays(d, 1)) {
    const offset = Math.round((Date.parse(d) - Date.parse(today)) / 86400000); // 86 400 000 ms = 1 day
    // ((x % 7) + 7) % 7 is a modulo that also works for negative numbers (-1 → 6).
    const hit = plan.find(([o]) => ((offset % 7) + 7) % 7 === ((o % 7) + 7) % 7);
    if (hit) sessions.push({ ...hit[1], date: d, source: d < today ? "done" : "planned" });
  }
  return { sessions, weightKg: null, live: false };
}
