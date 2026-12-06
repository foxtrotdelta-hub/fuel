// =============================================================================
// targets.ts: how much to eat each day. This is the "brain" of the app.
//
// Deliberately simple and explainable. Every adjustment adds a line to `reasons`,
// which the app shows under "Why this target?". If you want to change how targets
// are calculated, this is the file to edit. All numbers are in one place below.
//
// Overview for one day:
//
//   kcal  = body + daily life                       (BMR × activity factor)
//         + training that day                       (done or planned)
//         + extra carbs before a big day             (look ahead)
//         + extra carbs after a big day              (look back)
//         ± weight goal
//   carbs = a base amount per kg + most of the training energy as carbs (+ the extras)
//   protein = fixed g/kg
//   fat   = whatever kcal is left (but at least 0.8 g/kg)
//
// Then withCatchUp() can add a bit more if you clearly under-ate on recent days.
// =============================================================================

import type { Session } from "./intervals";
import type { Settings } from "./store";
import { addDays, round } from "./util";

/** How hard a day is, shown as the coloured dot in the day strip. */
export type Level = "rest" | "easy" | "moderate" | "hard" | "very hard";

/** One line of "Why this target?". */
export interface Reason {
  icon: string;
  text: string;
}

/** Carbs to eat *during* a long ride or run (gels, bars, drink). */
export interface Fuel {
  grams: number;
  perHour: number;
  name: string;
}

/** Everything the app needs to show one day's target. */
export interface DayTarget {
  date: string;
  kcal: number;
  carbs: number; // grams
  protein: number; // grams
  fat: number; // grams
  level: Level;
  trainingKcal: number;
  sessions: Array<Pick<Session, "name" | "type" | "minutes" | "kcal" | "source">>; // Pick = only these fields
  fuel: Fuel[];
  reasons: Reason[];
}

/** What you actually ate on a day (sum of its meals). */
export interface Eaten {
  kcal: number;
  carbs: number;
  protein: number;
  fat: number;
  meals: number; // how many meals were logged
}

// ---- The knobs -------------------------------------------------------------

// Daily life on top of your resting metabolism (BMR). 1.45 = you burn 45% more
// than lying in bed all day, from walking, cycling to class, standing, … (not training).
const NEAT = { low: 1.3, medium: 1.45, high: 1.6 } as const;

// Carbs (g per kg body weight) on a day without training. Your brain and daily
// life run largely on carbs; training adds on top of this.
const BASE_CARBS = { low: 3.5, medium: 4, high: 4.5 } as const;

// Sports where you eat during long sessions ("ride fuel").
const ENDURANCE = new Set(["ride", "run"]);

// -----------------------------------------------------------------------------

/**
 * How much of a session's energy should come back as carbs.
 * Harder efforts burn relatively more carbs (glycogen) and less fat, so they get
 * more. Intensity is the average effort as a share of FTP (0.65 = 65%).
 */
export function carbShare(s: Session): number {
  if (s.type === "WeightTraining" || s.type === "Workout") return 0.5;
  const i = s.intensity;
  if (i === null) return 0.65; // unknown intensity: assume a normal endurance effort
  if (i < 0.65) return 0.6; // very easy
  if (i < 0.75) return 0.7; // endurance / zone 2
  if (i < 0.85) return 0.8; // tempo, sweet spot, interval days
  return 0.85; // hard
}

/** Grams of carbs to put back for a list of sessions. 1 g carbs = 4 kcal. */
const sessionCarbs = (list: Session[]) => list.reduce((g, s) => g + (s.kcal * carbShare(s)) / 4, 0);

/** Label a day by how much energy the training costs. */
function levelOf(trainingKcal: number): Level {
  if (trainingKcal < 150) return "rest";
  if (trainingKcal < 700) return "easy";
  if (trainingKcal < 1500) return "moderate";
  if (trainingKcal < 2500) return "hard";
  return "very hard";
}

/** 210 → "3h30", 45 → "45'". */
function fmtDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h${m ? String(m).padStart(2, "0") : ""}` : `${m}'`;
}

const familyOf = (type: string) =>
  /Ride/.test(type) ? "ride" : /Run/.test(type) ? "run" : type;

/**
 * The target for one day, from training alone.
 *
 * @param date      the day to calculate, "YYYY-MM-DD"
 * @param byDate    all sessions, grouped by day (a Map: date → list of sessions)
 * @param s         your settings
 * @param weightKg  your weight
 */
export function baseTarget(date: string, byDate: Map<string, Session[]>, s: Settings, weightKg: number): DayTarget {
  const w = weightKg;
  const sessions = byDate.get(date) ?? [];
  const tomorrow = byDate.get(addDays(date, 1)) ?? [];
  const yesterday = byDate.get(addDays(date, -1)) ?? [];
  const reasons: Reason[] = [];

  // 1. Body + daily life.
  // BMR (Basal Metabolic Rate) = energy you'd burn resting all day.
  // This is the Mifflin-St Jeor formula, the standard estimate from weight, height, age and sex.
  const bmr = 10 * w + 6.25 * s.heightCm - 5 * s.age + (s.sex === "M" ? 5 : -161);
  const baseKcal = bmr * NEAT[s.activity];
  reasons.push({ icon: "🧍", text: `Body + daily life: ${round(baseKcal, 10)} kcal` });

  // 2. Training that day: add what each session burns.
  const trainingKcal = sessions.reduce((k, x) => k + x.kcal, 0);
  for (const x of sessions) {
    const verb = x.source === "done" ? "Done" : "Planned";
    reasons.push({ icon: x.source === "done" ? "✅" : "📅", text: `${verb}: ${x.name} (${fmtDuration(x.minutes)}) +${round(x.kcal, 10)} kcal` });
  }

  let carbs = BASE_CARBS[s.activity] * w + sessionCarbs(sessions);
  let kcal = baseKcal + trainingKcal;

  // 3. Look ahead: the day before a big session, eat extra carbs so your muscles
  //    start it with full glycogen stores. 30% of tomorrow's carb need, max 1.5 g/kg.
  const aheadRaw = sessionCarbs(tomorrow);
  if (aheadRaw > 150) {
    const extra = Math.min(aheadRaw * 0.3, 1.5 * w);
    carbs += extra;
    kcal += extra * 4;
    const big = [...tomorrow].sort((a, b) => b.kcal - a.kcal)[0]; // tomorrow's biggest session, for the label
    reasons.push({ icon: "⏭️", text: `Fuel up for tomorrow's ${big.name}: +${round(extra, 5)} g carbs` });
  }

  // 4. Look back: after a big day, a little extra to finish refilling glycogen.
  //    15% of yesterday's carb need, max 1 g/kg.
  const backRaw = sessionCarbs(yesterday);
  if (backRaw > 250) {
    const extra = Math.min(backRaw * 0.15, 1 * w);
    carbs += extra;
    kcal += extra * 4;
    reasons.push({ icon: "↩️", text: `Recovery from yesterday: +${round(extra, 5)} g carbs` });
  }

  // 5. Protein: fixed per kg. A bit more when losing weight, to protect muscle.
  let protein = s.proteinPerKg * w + (s.goal === "lose" ? 0.2 * w : 0);

  // 6. Weight goal. A deficit only on light days: big training days must stay fully fuelled.
  if (s.goal === "lose" && trainingKcal < 1000) {
    kcal -= 400;
    reasons.push({ icon: "📉", text: "Weight goal: −400 kcal (only on light days)" });
  } else if (s.goal === "gain") {
    kcal += 300;
    reasons.push({ icon: "📈", text: "Weight goal: +300 kcal" });
  }

  // 7. Fat fills the rest. 1 g fat = 9 kcal; carbs and protein are 4 kcal per gram.
  //    Carbs are capped at 12 g/kg (the top of sports-nutrition guidelines).
  carbs = Math.min(carbs, 12 * w);
  const minFat = 0.8 * w; // below this isn't healthy (hormones, vitamins A/D/E/K)
  let fat = (kcal - 4 * carbs - 4 * protein) / 9;
  if (fat < minFat) {
    // Not enough room for fat. When cutting, take it out of carbs (never below 3 g/kg).
    // Otherwise keep fat at the minimum and let total kcal go up a bit.
    if (s.goal === "lose") carbs = Math.max(3 * w, (kcal - 4 * protein - 9 * minFat) / 4);
    fat = minFat;
    kcal = 4 * carbs + 4 * protein + 9 * fat;
  }

  // 8. Ride fuel: for endurance sessions of 75 min or more, how many carbs to eat
  //    *during* the session. Uses your coach's g/h if the workout says it, otherwise
  //    60 g/h (70 g/h from 2h30). This is part of the day's carbs, not extra.
  const fuel: Fuel[] = sessions
    .filter((x) => ENDURANCE.has(familyOf(x.type)) && x.minutes >= 75)
    .map((x) => {
      const perHour = x.carbsPerHour ?? (x.minutes >= 150 ? 70 : 60);
      return { name: x.name, perHour, grams: round((perHour * x.minutes) / 60, 5) };
    });

  // Round everything so the app shows friendly numbers (3 240 kcal, 430 g).
  return {
    date,
    kcal: round(kcal, 10),
    carbs: round(carbs, 5),
    protein: round(protein, 5),
    fat: round(fat, 5),
    level: levelOf(trainingKcal),
    trainingKcal: round(trainingKcal, 10),
    sessions: sessions.map(({ name, type, minutes, kcal, source }) => ({ name, type, minutes, kcal, source })),
    fuel,
    reasons,
  };
}

/**
 * Catch-up: if you clearly ate too little over the last 3 days, add part of it back today.
 *
 * Only days that look completely logged count: at least 2 meals, and at least half
 * the target. That way a day you simply forgot to log doesn't make the app tell
 * you to eat 2 000 kcal extra.
 *
 * Rules: only if the total shortfall is over 600 kcal; add a third of it, at most
 * 500 kcal; 60% of the extra as carbs, 40% as fat.
 *
 * @param t     today's target from baseTarget()
 * @param past  for each of the last days: its target and what you ate
 */
export function withCatchUp(t: DayTarget, past: Array<{ target: DayTarget; eaten: Eaten }>, weightKg: number): DayTarget {
  const logged = past.filter((p) => p.eaten.meals >= 2 && p.eaten.kcal >= p.target.kcal * 0.5);
  if (logged.length === 0) return t;
  const deficit = logged.reduce((d, p) => d + (p.target.kcal - p.eaten.kcal), 0);
  if (deficit <= 600) return t;
  const extra = Math.min(deficit / 3, 500);
  const carbs = t.carbs + (extra * 0.6) / 4;
  const fat = t.fat + (extra * 0.4) / 9;
  // Return a new object instead of changing `t`: `...t` copies all fields, then we override some.
  return {
    ...t,
    kcal: round(t.kcal + extra, 10),
    carbs: round(Math.min(carbs, 12 * weightKg), 5),
    fat: round(fat, 5),
    reasons: [
      ...t.reasons,
      { icon: "⚖️", text: `You ate ~${round(deficit, 50)} kcal under target over the last ${logged.length === 1 ? "day" : logged.length + " days"}: +${round(extra, 10)} kcal today` },
    ],
  };
}
