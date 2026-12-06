-- Meals you logged. One row per meal.
CREATE TABLE IF NOT EXISTS meals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,            -- YYYY-MM-DD (local day the meal counts for)
  time TEXT NOT NULL,            -- HH:MM
  text TEXT NOT NULL,            -- what you typed
  label TEXT NOT NULL,           -- short name shown in the list
  kcal REAL NOT NULL,
  carbs REAL NOT NULL,
  protein REAL NOT NULL,
  fat REAL NOT NULL,
  items TEXT NOT NULL DEFAULT '[]',  -- JSON breakdown from the AI
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS meals_date ON meals(date);

-- Settings and short-lived caches (intervals.icu responses).
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
