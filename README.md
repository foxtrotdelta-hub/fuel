# Fuel

A phone-first nutrition log that sets daily targets from your intervals.icu training.

- **Log in one line.** Type or dictate "pasta bolognese and a glass of milk" and AI fills in the numbers. A plain number (`600`) logs kcal without AI.
- **One tap for repeats.** Meals you eat often show up as buttons. On ride days you also get an "Ate my ride fuel" button.
- **Targets follow your training.** Each day = body + daily life + today's sessions (done or planned), plus extra carbs before a big day and after a big day, plus a catch-up if you under-ate over the last 3 logged days. Tap *Why this target?* to see the breakdown.
- **Writes back to intervals.icu.** The day's kcal, carbs, protein and fat go into your intervals.icu wellness, so they show on your charts there.

## Put it online (one time, ~10 minutes)

> Not in Belgium? Change `TIMEZONE` and `FOOD_REGION` in `wrangler.jsonc` first.

You need a free [Cloudflare](https://dash.cloudflare.com/sign-up) account and your intervals.icu API key. Then, in this folder:

```bash
./setup.sh
```

It logs you in to Cloudflare, creates the database, publishes the app and asks for your intervals.icu key and a passcode for the app (stored encrypted at Cloudflare). At the end it prints your address, something like `https://fuel.<you>.workers.dev`. Open that on your phone → Share → **Add to Home Screen**.

Costs: nothing. Meal estimates use [Workers AI](https://developers.cloudflare.com/workers-ai/) (Llama 3.3), which is included in Cloudflare's free plan (about 300 meals a day).

**Optional: Claude for meal estimates.** A bit more accurate with vague descriptions, about 1 cent per meal. Create a key at console.anthropic.com, copy it, then run `./set-key.sh ANTHROPIC_API_KEY`. The app uses Claude whenever that key is set, and the free AI otherwise. To go back: `npx wrangler secret delete ANTHROPIC_API_KEY`.

## Change something later

| What | How |
|---|---|
| Publish a new version | `npx wrangler deploy` |
| Change a key or the passcode | Copy it, then `./set-key.sh INTERVALS_API_KEY` (or `ANTHROPIC_API_KEY`, `APP_TOKEN`) |
| Weight, height, age, goal, protein | ⚙︎ in the app |
| Training looks stale | ⚙︎ → Refresh training from intervals.icu (otherwise it refreshes every 10 min) |

## Run it on your Mac (for development)

```bash
cp .dev.vars.example .dev.vars   # fill in keys, or leave empty for demo data
npm run db:local
npm run dev                      # http://localhost:8787
```

## How the code is organised

Every file starts with a comment explaining what it does, and the code is commented throughout. A good reading order:

| File | What it does |
|---|---|
| `src/index.ts` | The server. Receives every request and routes `/api/...` calls. Start here: the top lists every API endpoint. |
| `src/targets.ts` | How much to eat each day. All the numbers you might want to tweak are here. |
| `src/intervals.ts` | Reads planned and finished training from intervals.icu, writes nutrition back. |
| `src/ai.ts` | Turns meal text into numbers: Cloudflare's free AI by default, Claude if you add a key. |
| `src/store.ts` | Database reads and writes (meals, settings, cache). |
| `src/util.ts` | Date and number helpers. |
| `public/index.html` | The screen's skeleton. |
| `public/app.js` | Runs on the phone: talks to the API and draws the screen. |
| `public/style.css` | Colours and layout, light and dark mode. |
| `migrations/0001_init.sql` | Creates the database tables. |
| `wrangler.jsonc` | Cloudflare configuration (name, database, time zone, region). |
| `setup.sh` | One-command setup and deploy. |

Tech: [Cloudflare Workers](https://developers.cloudflare.com/workers/) (server), [D1](https://developers.cloudflare.com/d1/) (SQLite database), TypeScript, plain JavaScript in the browser (no framework), [Workers AI](https://developers.cloudflare.com/workers-ai/) for meal estimates (optionally Claude via the [Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript)).

## How the targets work

All in `src/targets.ts`:

- **Body + daily life**: Mifflin-St Jeor BMR × 1.3 / 1.45 / 1.6 depending on the activity setting.
- **Training**: planned rides use the workout's kJ (≈ kcal burned); finished sessions use the calories from your Garmin/Wahoo; anything else is estimated from duration and intensity. Walks are left out (covered by daily life).
- **Carbs**: 3.5–4.5 g/kg base + 60–85% of training kcal (more for harder sessions) + 30% of tomorrow's training carbs (big days) + 15% of yesterday's (big days). Capped at 12 g/kg.
- **Protein**: 1.8 g/kg (setting). **Fat**: the rest, at least 0.8 g/kg.
- **Ride fuel**: the g/h your coach writes in the workout ("70-90g glucide /heure"), otherwise 60–70 g/h for rides over 75 min. It's part of the day's carbs, not extra.

## Contributing

Issues and pull requests are welcome. Before sending a change, `npm run check` should pass (TypeScript type check).

## License

[MIT](LICENSE): you can use, change and share this code freely, as long as you keep the license notice.
