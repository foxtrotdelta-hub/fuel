// =============================================================================
// app.js: the code that runs on your phone, inside the browser.
//
// It's plain JavaScript, no framework. The pattern is always the same:
//   1. you tap something
//   2. we ask the server (src/index.ts) via /api/...
//   3. the server answers with the whole day as JSON
//   4. render() redraws the screen from that answer
// Because the server always sends the complete day, the screen can't get out of sync.
//
// The HTML skeleton is in index.html; this file fills in the parts that change.
// =============================================================================

// ---------- Small helpers ----------

// $("meals") is short for document.getElementById("meals"): find an element by its id.
const $ = (id) => document.getElementById(id);

// Format a number with a space between thousands: 3240 → "3 240".
const fmt = (n) => Math.round(n).toLocaleString("en-US").replace(/,/g, " ");

// "Escape" text before putting it into HTML. Otherwise a meal named <script>…
// would be run as code instead of shown as text. Every text from the user or the
// server goes through esc() before it's inserted.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let day = null; // the last answer from /api/day (everything on screen)
let date = null; // the day being shown, "YYYY-MM-DD" (null = today)

// ---------- Talking to the server ----------

/**
 * Call the server and return its JSON answer.
 * Sends the passcode (saved in this phone's localStorage) with every request.
 * If the server says 401 (passcode missing or wrong), ask for it and try again.
 */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", "x-app-token": localStorage.getItem("fuel-token") || "", ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    await askPasscode();
    return api(path, opts);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

/** Show the passcode dialog and wait until it's submitted. The code is remembered on this device. */
function askPasscode() {
  return new Promise((resolve) => {
    const dlg = $("lock");
    $("lockForm").onsubmit = () => {
      localStorage.setItem("fuel-token", $("lockInput").value.trim());
      resolve();
    };
    if (!dlg.open) dlg.showModal();
    $("lockInput").focus();
  });
}

// ---------- Dates ----------

/** addDays("2026-12-06", 1) → "2026-12-07". Same as in src/util.ts. */
function addDays(d, n) {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

/** Title at the top: "Today", "Yesterday", "Tomorrow", or e.g. "Thu 11 Dec". */
function dayName(d, today) {
  const diff = Math.round((Date.parse(d) - Date.parse(today)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  if (diff === 1) return "Tomorrow";
  return new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/** Label in the day strip: "Today" or a weekday ("Mon"). */
function shortDay(d, today) {
  if (d === today) return "Today";
  return new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
}

// ---------- Drawing the screen ----------

// Dot colour per training level (the colours are defined in style.css).
const LEVEL_COLOR = { rest: "var(--rest)", easy: "var(--easy)", moderate: "var(--moderate)", hard: "var(--hard)", "very hard": "var(--veryhard)" };

/**
 * Redraw everything from one /api/day answer `d`.
 * d.target = what to eat, d.eaten = what you ate so far, d.meals = the list, etc.
 * (see buildDay() in src/index.ts for the full shape)
 */
function render(d) {
  day = d;
  date = d.date;
  const t = d.target;
  const e = d.eaten;

  $("dayTitle").textContent = dayName(d.date, d.today);
  document.title = `Fuel · ${dayName(d.date, d.today)}`;

  // The 5-day strip: one button per day with its kcal target and main session.
  $("strip").innerHTML = d.strip
    .map(
      (s) => `<button data-date="${s.date}" class="${s.date === d.date ? "sel" : ""}">
        <div class="d">${shortDay(s.date, d.today)}</div>
        <div class="k">${fmt(s.kcal)}</div>
        <div class="l"><span class="dot" style="background:${LEVEL_COLOR[s.level]}"></span>${esc(s.label)}</div>
      </button>`,
    )
    .join("");

  // The big number. Three cases:
  //   - a future day with nothing logged: show the target itself
  //   - under target: show what's left ("2 730 kcal to go")
  //   - over target: show how much over, in red
  const left = t.kcal - e.kcal;
  const isFuture = d.date > d.today;
  if (isFuture && e.meals === 0) {
    $("kcalLeft").textContent = fmt(t.kcal);
    $("kcalLeft").className = "big-num";
    $("kcalSub").textContent = `kcal target · ${t.level === "rest" ? "rest day" : t.level + " day"}`;
  } else if (left >= 0) {
    $("kcalLeft").textContent = fmt(left);
    $("kcalLeft").className = "big-num";
    $("kcalSub").textContent = `kcal to go · ${fmt(e.kcal)} of ${fmt(t.kcal)} eaten`;
  } else {
    $("kcalLeft").textContent = "+" + fmt(-left);
    $("kcalLeft").className = "big-num over";
    $("kcalSub").textContent = `kcal over · ${fmt(e.kcal)} of ${fmt(t.kcal)} eaten`;
  }

  // One progress bar per macro. The bar turns red when you're more than 10% over.
  const bar = (key, name, eaten, target, unit) => {
    const pct = target ? Math.min(100, (eaten / target) * 100) : 0;
    const over = eaten > target * 1.1;
    return `<div class="bar-row"><span class="name">${name}</span>
      <div class="bar ${key} ${over ? "over" : ""}"><i style="width:${pct}%"></i></div>
      <span class="val">${fmt(eaten)} / ${fmt(target)}${unit}</span></div>`;
  };
  $("bars").innerHTML =
    bar("carbs", "Carbs", e.carbs, t.carbs, " g") + bar("protein", "Protein", e.protein, t.protein, " g") + bar("fat", "Fat", e.fat, t.fat, " g");

  // "Why this target?": the reasons from src/targets.ts, plus the ride-fuel advice.
  const fuelReasons = t.fuel.map((f) => ({ icon: "🍌", text: `During ${f.name}: ~${f.grams} g carbs (${f.perHour} g/h). Already counted in today's carbs.` }));
  $("reasons").innerHTML = [...t.reasons, ...fuelReasons].map((r) => `<li><span>${r.icon}</span><span>${esc(r.text)}</span></li>`).join("");

  // One-tap buttons: the planned ride fuel first (until you've logged it), then your frequent meals.
  const loggedFuel = d.meals.some((m) => m.label === "On-bike fuel");
  const fuelChips = loggedFuel ? [] : t.fuel.map((f) => `<button type="button" class="chip fuel" data-fuel="${f.grams}">🍌 Ate my ride fuel<small>${f.grams} g</small></button>`);
  const quick = d.quick.map((m) => `<button type="button" class="chip" data-repeat="${m.id}">${esc(m.label)}<small>${fmt(m.kcal)}</small></button>`);
  $("chips").innerHTML = [...fuelChips, ...quick].join("");

  // The list of meals (or a hint when it's empty).
  $("mealsTitle").textContent = d.meals.length ? `Meals · ${fmt(e.kcal)} kcal` : "Meals";
  $("meals").innerHTML = d.meals.length
    ? d.meals.map(mealHtml).join("")
    : `<li class="empty">${isFuture ? "Nothing logged for this day." : "Nothing logged yet. Type what you ate above. Tip: tap the 🎤 on your keyboard to dictate."}</li>`;

  // Small status line at the bottom: demo mode, connection problems, which weight is used.
  const notes = [];
  if (!d.intervals.live && !d.intervals.error) notes.push("Demo training plan: connect intervals.icu to use yours.");
  if (d.intervals.error) notes.push(`intervals.icu: ${d.intervals.error}`);
  if (!d.ai) notes.push("AI estimates are off: you can still log a number like 600 (kcal).");
  notes.push(`Weight ${d.weightKg} kg (${d.weightSource})`);
  $("foot").textContent = notes.join(" · ");
}

/** HTML for one meal card. The food breakdown is hidden in a <details> you can tap open. */
function mealHtml(m) {
  const items = m.items.length > 1 || (m.items[0] && m.items[0].amount)
    ? `<details><summary>${esc(m.text)}</summary><ul>${m.items
        .map((i) => `<li>${esc(i.name)}${i.amount ? ` (${esc(i.amount)})` : ""}: ${fmt(i.kcal)} kcal</li>`)
        .join("")}</ul></details>`
    : "";
  // data-scale / data-del are read by the click handler further down.
  return `<li class="meal" data-id="${m.id}">
    <div class="meal-top"><span class="meal-name">${esc(m.label)}</span><span class="meal-kcal">${fmt(m.kcal)}</span></div>
    <div class="meal-meta">${esc(m.time)} · ${fmt(m.carbs)} g carbs · ${fmt(m.protein)} g protein · ${fmt(m.fat)} g fat</div>
    ${items}
    <div class="meal-actions">
      <button data-scale="0.75">Smaller</button>
      <button data-scale="1.25">Bigger</button>
      <button class="del" data-del="1">Delete</button>
    </div>
  </li>`;
}

// ---------- Toast (the little message at the bottom) ----------

let toastTimer;
/**
 * Show a short message. With `action` ({ label, run }), it gets a button, e.g. "Undo".
 * It disappears by itself after a few seconds (longer when there's a button).
 */
function toast(msg, action) {
  const el = $("toast");
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action.label)}</button>` : ""}`;
  if (action) el.querySelector("button").onclick = () => { el.classList.remove("show"); action.run(); };
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), action ? 6000 : 3500);
}

// ---------- What happens when you tap things ----------

/** Load a day (or today when `d` is null) and draw it. */
async function load(d = date) {
  try {
    render(await api(`/api/day${d ? `?date=${d}` : ""}`));
  } catch (err) {
    toast(err.message);
  }
}

/**
 * Log a meal from text. While the AI is thinking (a second or two), a greyed-out
 * "Estimating…" card is shown straight away, so the app feels instant. If it
 * fails, your text is put back in the box so you don't have to retype it.
 */
async function logMeal(text) {
  const btn = $("logBtn");
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>';
  const pending = document.createElement("li");
  pending.className = "meal pending";
  pending.innerHTML = `<div class="meal-top"><span class="meal-name">${esc(text)}</span><span class="meal-kcal"><span class="spinner"></span></span></div><div class="meal-meta">Estimating…</div>`;
  const list = $("meals");
  if (list.querySelector(".empty")) list.innerHTML = "";
  list.prepend(pending);
  try {
    const res = await api("/api/meals", { method: "POST", body: { text, date } });
    render(res.day);
    toast(`Logged ${res.meal.label} · ${fmt(res.meal.kcal)} kcal`);
  } catch (err) {
    pending.remove();
    $("mealText").value = text;
    toast(err.message);
  } finally {
    // `finally` runs whether it worked or not: always re-enable the button.
    btn.disabled = false;
    btn.textContent = "Log";
  }
}

// The Log button (and pressing Enter) submits the form.
$("logForm").addEventListener("submit", (ev) => {
  ev.preventDefault(); // stop the browser from reloading the page, which is what forms do by default
  const text = $("mealText").value.trim();
  if (!text) return $("mealText").focus();
  $("mealText").value = "";
  $("mealText").blur(); // hide the phone keyboard
  logMeal(text);
});
// Enter = log. Shift+Enter = new line (on a computer).
$("mealText").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    $("logForm").requestSubmit();
  }
});

// One-tap buttons. A single listener on the container handles all buttons in it
// ("event delegation"), so it keeps working after render() replaces the buttons.
$("chips").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  b.disabled = true; // prevent double taps from logging twice
  try {
    const res = b.dataset.fuel
      ? await api("/api/meals/fuel", { method: "POST", body: { date, grams: Number(b.dataset.fuel) } })
      : await api("/api/meals/repeat", { method: "POST", body: { id: Number(b.dataset.repeat), date } });
    render(res.day);
    toast(`Logged ${res.meal.label}`, { label: "Undo", run: () => remove(res.meal.id, true) });
  } catch (err) {
    toast(err.message);
    b.disabled = false;
  }
});

/**
 * Delete a meal, then offer Undo. Undo sends the deleted meal back to the server
 * to be saved again. `silent` = no Undo offer (used when undoing a one-tap log).
 */
async function remove(id, silent) {
  const res = await api(`/api/meals/${id}`, { method: "DELETE" });
  render(res.day);
  if (!silent) {
    toast(`Deleted ${res.meal.label}`, {
      label: "Undo",
      run: async () => render((await api("/api/meals/restore", { method: "POST", body: res.meal })).day),
    });
  }
}

// Smaller / Bigger / Delete on a meal card (event delegation again).
$("meals").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  const li = ev.target.closest(".meal");
  if (!b || !li) return;
  const id = Number(li.dataset.id);
  try {
    if (b.dataset.del) return await remove(id);
    if (b.dataset.scale) {
      const res = await api(`/api/meals/${id}`, { method: "PATCH", body: { scale: Number(b.dataset.scale) } });
      render(res.day);
    }
  } catch (err) {
    toast(err.message);
  }
});

// Day navigation: tap a day in the strip, the arrows, or the title (= back to today).
$("strip").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (b) load(b.dataset.date);
});
$("prev").onclick = () => load(addDays(date, -1));
$("next").onclick = () => load(addDays(date, 1));
$("dayTitle").onclick = () => load(day?.today);

// ---------- Settings dialog ----------

// Open: load the current settings into the form fields (matched by their `name`).
$("openSettings").onclick = async () => {
  const s = await api("/api/settings");
  const f = $("settingsForm");
  for (const [k, v] of Object.entries(s)) if (f.elements[k]) f.elements[k].value = v ?? "";
  $("weightHint").textContent = s.weightKg ? "Leave empty to use your weight from intervals.icu." : `Using ${day?.weightKg} kg from ${day?.weightSource}.`;
  $("settings").showModal();
};
// Close: if you pressed Save, send the fields to the server, then redraw with the new targets.
$("settings").addEventListener("close", async () => {
  if ($("settings").returnValue !== "save") return;
  const f = $("settingsForm");
  const num = (k) => (f.elements[k].value === "" ? null : Number(f.elements[k].value)); // empty field → null
  try {
    await api("/api/settings", {
      method: "PUT",
      body: {
        weightKg: num("weightKg"), heightCm: num("heightCm"), age: num("age"), proteinPerKg: num("proteinPerKg"),
        sex: f.elements.sex.value, activity: f.elements.activity.value, goal: f.elements.goal.value,
      },
    });
    toast("Saved");
    load();
  } catch (err) {
    toast(err.message);
  }
});
// "Refresh training": forget cached intervals.icu data and reload.
$("refreshBtn").onclick = async () => {
  $("settings").close();
  await api("/api/refresh", { method: "POST" });
  await load();
  toast("Training refreshed");
};

// When you come back to the app (e.g. after a ride, when the new activity has
// synced), reload so the numbers are up to date.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && day) load(date === day.today ? null : date);
});

// Start: show today.
load(null);
