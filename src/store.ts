// =============================================================================
// store.ts: everything that reads or writes the database.
//
// The database is Cloudflare D1, which is SQLite running at Cloudflare. It has
// two tables (created in migrations/0001_init.sql):
//
//   meals  one row per meal you logged
//   kv     a simple "key → value" table, used for your settings and for
//          remembering intervals.icu answers for a few minutes (a cache)
//
// All functions here are `async`: talking to the database takes a moment, so they
// return a Promise and callers write `await` to wait for the result.
//
// SQL values are always passed with `?` placeholders and `.bind(...)`, never glued
// into the SQL text. That protects against SQL injection (someone typing SQL
// code as a meal name).
// =============================================================================

/** Your personal settings, edited with the ⚙︎ button in the app. */
export interface Settings {
  weightKg: number | null; // null = take it from intervals.icu
  heightCm: number;
  age: number;
  sex: "M" | "F";
  goal: "maintain" | "lose" | "gain";
  activity: "low" | "medium" | "high"; // how active daily life is, outside training
  proteinPerKg: number; // grams of protein per kg of body weight per day
}

/** Used until you change something in the settings. */
export const DEFAULT_SETTINGS: Settings = {
  weightKg: null,
  heightCm: 180,
  age: 25,
  sex: "M",
  goal: "maintain",
  activity: "medium",
  proteinPerKg: 1.8,
};

/** One logged meal, as the rest of the app sees it. */
export interface Meal {
  id: number; // unique number the database gives each meal
  date: string; // the day it counts for, "YYYY-MM-DD"
  time: string; // "HH:MM"
  text: string; // exactly what you typed
  label: string; // short name shown in the list, e.g. "Pasta bolognese"
  kcal: number;
  carbs: number; // grams
  protein: number; // grams
  fat: number; // grams
  items: MealItem[]; // the breakdown per food, from the AI
}

/** One food inside a meal, e.g. "pasta, 250 g cooked, 400 kcal…". */
export interface MealItem {
  name: string;
  amount: string;
  kcal: number;
  carbs_g: number;
  protein_g: number;
  fat_g: number;
}

// -----------------------------------------------------------------------------
// The kv table: settings and cache
// -----------------------------------------------------------------------------

/**
 * Read a value from the kv table. Values are stored as JSON text and turned back
 * into objects here. If `maxAgeSec` is given and the value is older than that,
 * it counts as missing (that's how cached intervals.icu data expires).
 * `<T>` is a "generic": the caller says what type it expects back.
 */
export async function kvGet<T>(db: D1Database, key: string, maxAgeSec?: number): Promise<T | null> {
  const row = await db.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(key).first<{ value: string; updated_at: number }>();
  if (!row) return null;
  if (maxAgeSec !== undefined && Date.now() / 1000 - row.updated_at > maxAgeSec) return null;
  return JSON.parse(row.value) as T;
}

/** Save a value (insert it, or overwrite it if the key already exists: an "upsert"). */
export async function kvSet(db: D1Database, key: string, value: unknown): Promise<void> {
  await db
    .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, JSON.stringify(value), Math.floor(Date.now() / 1000))
    .run();
}

/**
 * "Give me this value, but if you fetched it less than `maxAgeSec` seconds ago,
 * reuse the saved copy." `load` is the function that fetches it fresh.
 *
 * This keeps the app fast (no waiting on intervals.icu on every screen) and
 * polite to intervals.icu (fewer requests).
 */
export async function cached<T>(db: D1Database, key: string, maxAgeSec: number, load: () => Promise<T>): Promise<T> {
  const hit = await kvGet<T>(db, "cache:" + key, maxAgeSec);
  if (hit !== null) return hit;
  const value = await load();
  await kvSet(db, "cache:" + key, value);
  return value;
}

/** Forget all cached intervals.icu data (the "Refresh training" button). */
export async function clearCache(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM kv WHERE key LIKE 'cache:%'").run();
}

/** Your settings: whatever you saved, with defaults filling any gaps. */
export async function getSettings(db: D1Database): Promise<Settings> {
  const stored = await kvGet<Partial<Settings>>(db, "settings");
  // `{ ...a, ...b }` copies a, then b on top: saved values win over defaults.
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

/**
 * Save settings sent from the app. Every field is checked before it's accepted,
 * because anything arriving over the internet could be nonsense (a weight of
 * -5 kg, a typo, …). Invalid fields are simply ignored.
 */
export async function saveSettings(db: D1Database, patch: Partial<Settings>): Promise<Settings> {
  const current = await getSettings(db);
  const next: Settings = { ...current };
  if (patch.weightKg === null || (typeof patch.weightKg === "number" && patch.weightKg > 30 && patch.weightKg < 200)) next.weightKg = patch.weightKg;
  if (typeof patch.heightCm === "number" && patch.heightCm > 120 && patch.heightCm < 230) next.heightCm = patch.heightCm;
  if (typeof patch.age === "number" && patch.age > 10 && patch.age < 100) next.age = patch.age;
  if (patch.sex === "M" || patch.sex === "F") next.sex = patch.sex;
  if (patch.goal === "maintain" || patch.goal === "lose" || patch.goal === "gain") next.goal = patch.goal;
  if (patch.activity === "low" || patch.activity === "medium" || patch.activity === "high") next.activity = patch.activity;
  if (typeof patch.proteinPerKg === "number" && patch.proteinPerKg >= 1 && patch.proteinPerKg <= 3) next.proteinPerKg = patch.proteinPerKg;
  await kvSet(db, "settings", next);
  return next;
}

// -----------------------------------------------------------------------------
// The meals table
// -----------------------------------------------------------------------------

// In the database, `items` is stored as JSON text. This type describes a raw row,
// and toMeal() turns it into a proper Meal with `items` as a real list.
type MealRow = Omit<Meal, "items"> & { items: string };
const toMeal = (r: MealRow): Meal => ({ ...r, items: JSON.parse(r.items || "[]") });

/** All meals from `oldest` to `newest` (both included), in the order you ate them. */
export async function mealsBetween(db: D1Database, oldest: string, newest: string): Promise<Meal[]> {
  const { results } = await db
    .prepare("SELECT * FROM meals WHERE date >= ? AND date <= ? ORDER BY date, time, id")
    .bind(oldest, newest)
    .all<MealRow>();
  return results.map(toMeal);
}

/** One meal by its id, or null if it doesn't exist. */
export async function getMeal(db: D1Database, id: number): Promise<Meal | null> {
  const r = await db.prepare("SELECT * FROM meals WHERE id = ?").bind(id).first<MealRow>();
  return r ? toMeal(r) : null;
}

/**
 * Save a new meal. `Omit<Meal, "id">` means "a Meal without the id field",
 * because the database picks the id. `RETURNING *` hands back the saved row, id included.
 */
export async function insertMeal(db: D1Database, m: Omit<Meal, "id">): Promise<Meal> {
  const r = await db
    .prepare("INSERT INTO meals (date, time, text, label, kcal, carbs, protein, fat, items) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
    .bind(m.date, m.time, m.text, m.label, m.kcal, m.carbs, m.protein, m.fat, JSON.stringify(m.items))
    .first<MealRow>();
  return toMeal(r!); // `!` = "trust me, this isn't null": an INSERT … RETURNING always returns the row
}

/** Make a meal bigger or smaller (the Smaller / Bigger buttons): multiply every number by `factor`. */
export async function scaleMeal(db: D1Database, id: number, factor: number): Promise<Meal | null> {
  const m = await getMeal(db, id);
  if (!m) return null;
  const s = (n: number) => Math.round(n * factor);
  const items = m.items.map((i) => ({ ...i, kcal: s(i.kcal), carbs_g: s(i.carbs_g), protein_g: s(i.protein_g), fat_g: s(i.fat_g) }));
  await db
    .prepare("UPDATE meals SET kcal = ?, carbs = ?, protein = ?, fat = ?, items = ? WHERE id = ?")
    .bind(s(m.kcal), s(m.carbs), s(m.protein), s(m.fat), JSON.stringify(items), id)
    .run();
  return getMeal(db, id);
}

/** Delete a meal. Returns the deleted meal so the app can offer "Undo" (re-saving it). */
export async function deleteMeal(db: D1Database, id: number): Promise<Meal | null> {
  const m = await getMeal(db, id);
  if (m) await db.prepare("DELETE FROM meals WHERE id = ?").bind(id).run();
  return m;
}

/**
 * Meals you eat often, for the one-tap buttons under the text box.
 *
 * How the SQL works:
 *  - the inner query groups meals by name (ignoring upper/lower case), counting
 *    how often each was eaten (`n`) and remembering the newest copy (`last_id`);
 *  - the outer query fetches that newest copy of each;
 *  - most frequent first, ties broken by most recent; at most 8 buttons.
 * "On-bike fuel" is left out because it has its own button.
 */
export async function frequentMeals(db: D1Database, since: string): Promise<Meal[]> {
  const { results } = await db
    .prepare(
      `SELECT m.* FROM meals m
       JOIN (SELECT lower(label) AS k, max(id) AS last_id, count(*) AS n FROM meals WHERE date >= ? AND label != 'On-bike fuel' GROUP BY lower(label)) g
         ON m.id = g.last_id
       ORDER BY g.n DESC, g.last_id DESC LIMIT 8`,
    )
    .bind(since)
    .all<MealRow>();
  return results.map(toMeal);
}
