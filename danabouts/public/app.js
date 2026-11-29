/* Danabouts — where you were, day by day, from your Flighty flights plus anything you add. */

const $ = (s) => document.querySelector(s);
const state = { days: [], flights: [], stays: [], year: null, showAll: false, addKind: "stay" };

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

// replaceChildren, but skipping the false/null that `cond && h(...)` leaves behind.
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));

async function api(method, path, body, type = "application/json") {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: body ? { "content-type": type } : {},
    body: body == null ? undefined : type === "application/json" ? JSON.stringify(body) : body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

/* ---------- dates ---------- */
const pad = (n) => String(n).padStart(2, "0");
function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const asDate = (iso) => new Date(iso + "T00:00:00");
function addDays(iso, n) {
  const d = asDate(iso);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const daysBetween = (a, b) => Math.round((asDate(b) - asDate(a)) / 86400000);
function fmtDay(iso, withYear) {
  const d = asDate(iso);
  const opts = { month: "short", day: "numeric" };
  if (withYear || d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString(undefined, opts);
}
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* ---------- places and colors ---------- */
const placeKey = (d) => d.city + "|" + d.country;
const PALETTE = ["#1f8f7e", "#3b7dd8", "#e07a2f", "#8a5cd0", "#d6488c", "#4f9d3a", "#c99a1c", "#d0453b", "#4a5bc4", "#8c6239", "#1aa3c4", "#7d8b2a"];
let colors = new Map();
function assignColors() {
  // Where you spend the most days gets the first color, so home stays the same teal.
  const counts = new Map();
  for (const d of state.days) counts.set(placeKey(d), (counts.get(placeKey(d)) || 0) + 1);
  colors = new Map([...counts].sort((a, b) => b[1] - a[1]).map(([k], i) => [k, PALETTE[i % PALETTE.length]]));
}
const colorOf = (d) => colors.get(placeKey(d)) || "var(--faint)";
const dayByDate = () => new Map(state.days.map((d) => [d.date, d]));
const flightById = (id) => state.flights.find((f) => f.id === id);
const flightName = (f) => [f.airline, f.flight].filter(Boolean).join(" ");

// Runs of days in the same place.
function segments() {
  const out = [];
  for (const d of state.days) {
    const last = out[out.length - 1];
    if (last && placeKey(last) === placeKey(d) && addDays(last.end, 1) === d.date) {
      last.end = d.date;
      last.count++;
      if (d.kind === "stay") last.stay = true;
    } else out.push({ city: d.city, country: d.country, start: d.date, end: d.date, count: 1, stay: d.kind === "stay" });
  }
  return out;
}

/* ---------- rendering ---------- */
function render() {
  assignColors();
  renderNow();
  renderLookup();
  renderYear();
  renderTimeline();
}

function renderNow() {
  const el = $("#now");
  const today = todayISO();
  if (!state.days.length) {
    el.className = "card empty";
    fill(el, h("div", {},
      h("strong", {}, "Upload your Flighty flights to start"),
      "In Flighty, export your flights as a CSV (in its settings), then click ",
      h("b", {}, "Upload Flighty CSV"), " or drop the file anywhere on this page."));
    return;
  }
  el.className = "card now";
  const d = dayByDate().get(today);
  const seg = segments().find((s) => s.start <= today && today <= s.end);
  const next = state.flights.find((f) => !f.canceled && f.date >= today);
  fill(el,
    h("div", { class: "pin" }, "📍"),
    h("div", {},
      h("div", { class: "where" }, d ? d.city : "Somewhere", d?.country && h("span", { class: "country", style: "font-weight:400;color:var(--muted)" }, ", " + d.country)),
      h("div", { class: "sub" },
        seg && `Since ${fmtDay(seg.start)} · ${plural(daysBetween(seg.start, today) + 1, "day")}`,
        next && ` · Next flight ${next.date === today ? "today" : fmtDay(next.date)}: ${next.origin} → ${next.dest}`)));
}

function renderLookup() {
  const when = $("#when");
  if (!when.value) when.value = todayISO();
  const d = dayByDate().get(when.value);
  const first = state.days[0]?.date;
  const out = $("#answer");
  if (!state.days.length) return fill(out);
  if (!d) return fill(out, h("span", { class: "muted" }, first && when.value < first ? `No record — that's before your first flight (${fmtDay(first, true)}).` : "No record for that day."));
  const flights = d.flights.map(flightById).filter((f) => f && !f.canceled);
  fill(out,
    h("span", { class: "sw-inline", style: `display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;background:${colorOf(d)}` }),
    d.city, d.country && h("span", { class: "muted" }, ", " + d.country),
    flights.length > 0 && h("span", { class: "muted" }, ` — flew ${flights.map((f) => `${f.origin} → ${f.dest}`).join(", ")}`),
    d.kind === "stay" && h("span", { class: "muted" }, " (added by you)"));
}

function renderYear() {
  const today = todayISO();
  const years = state.days.length ? [Number(state.days[0].date.slice(0, 4)), Number(state.days[state.days.length - 1].date.slice(0, 4))] : [new Date().getFullYear(), new Date().getFullYear()];
  if (state.year == null) state.year = Math.min(Math.max(new Date().getFullYear(), years[0]), years[1]);
  const y = state.year;
  $("#year-label").textContent = y;
  $("#prev-year").disabled = y <= years[0];
  $("#next-year").disabled = y >= years[1];

  const byDate = dayByDate();
  const cells = [];
  for (let m = 0; m < 12; m++) {
    cells.push(h("div", { class: "m" }, new Date(y, m, 1).toLocaleDateString(undefined, { month: "short" })));
    const len = new Date(y, m + 1, 0).getDate();
    for (let n = 1; n <= 31; n++) {
      if (n > len) { cells.push(h("div", { class: "d none" })); continue; }
      const iso = `${y}-${pad(m + 1)}-${pad(n)}`;
      const d = byDate.get(iso);
      cells.push(h("div", {
        class: "d" + (iso > today ? " future" : "") + (iso === today ? " today" : "") + (d?.flights.length ? " flew" : ""),
        style: d ? `background:${colorOf(d)}` : null,
        title: `${fmtDay(iso, true)} — ${d ? d.city + (d.country ? ", " + d.country : "") + (d.flights.length ? " ✈" : "") : "no record"}`,
        onclick: () => { $("#when").value = iso; renderLookup(); $("#when").scrollIntoView({ block: "center", behavior: "smooth" }); },
      }));
    }
  }
  fill($("#calendar"), ...cells);

  // Days counted where you slept, up to today.
  const inYear = state.days.filter((d) => d.date.startsWith(y + "-") && d.date <= today);
  const tally = (key) => {
    const m = new Map();
    for (const d of inYear) m.set(key(d), { n: (m.get(key(d))?.n || 0) + 1, d });
    return [...m].sort((a, b) => b[1].n - a[1].n);
  };
  const countries = tally((d) => d.country || "Unknown");
  const cities = tally(placeKey);
  fill($("#totals"),
    inYear.length ? [
      h("div", {}, h("h3", {}, "Countries"), countries.map(([name, { n }]) =>
        h("div", { class: "tally" }, name, h("span", { class: "n" }, plural(n, "day"))))),
      h("div", {}, h("h3", {}, "Cities"), cities.slice(0, 12).map(([, { n, d }]) =>
        h("div", { class: "tally" }, h("span", { class: "sw", style: `background:${colorOf(d)}` }), d.city, h("span", { class: "n" }, plural(n, "day"))))),
      h("p", { class: "note" }, `${plural(inYear.length, "day")} recorded in ${y}${y === new Date().getFullYear() ? " so far" : ""}. Each day counts where you went to sleep; outlined squares are days you flew.`),
    ] : h("p", { class: "note" }, `Nothing recorded in ${y}.`));
}

function renderTimeline() {
  const today = todayISO();
  const segs = segments();
  // Newest first: each place, then the flights that brought you there — so every flight sits
  // between where it left from and where it landed (a canceled one stays on its day).
  const items = [];
  const flightsByDay = new Map();
  for (const f of state.flights) {
    const day = f.canceled ? f.date : f.arr_date;
    flightsByDay.set(day, [...(flightsByDay.get(day) || []), f]);
  }
  for (const s of segs.slice().reverse()) {
    const legs = [];
    for (let d = s.end; d >= s.start; d = addDays(d, -1)) for (const f of (flightsByDay.get(d) || []).slice().reverse()) legs.push(f);
    items.push({ s, legs });
  }
  const shown = state.showAll ? items : items.slice(0, 30);
  const stayFor = (s) => state.stays.filter((st) => st.start_date <= s.end && (st.end_date || "9999") >= s.start && st.city === s.city);
  const el = $("#timeline");
  fill(el,
    ...shown.flatMap(({ s, legs }) => [
      h("div", { class: "stay" + (s.start > today ? " upcoming" : "") },
        h("span", { class: "sw", style: `background:${colors.get(placeKey(s))}` }),
        h("div", {},
          h("div", {}, h("span", { class: "city" }, s.city), s.country && h("span", { class: "country" }, ", " + s.country),
            s.start <= today && today <= s.end && h("span", { class: "tag" }, "Now"),
            s.start > today && h("span", { class: "tag" }, "Upcoming"),
            s.stay && h("span", { class: "tag" }, "Added")),
          h("div", { class: "when" }, s.start === s.end ? fmtDay(s.start) : `${fmtDay(s.start)} – ${fmtDay(s.end)}`)),
        h("span", { class: "len" }, plural(s.count, "day")),
        s.stay && stayFor(s).map((st) => h("button", { class: "x", title: "Remove what you added", onclick: () => removeStay(st) }, "✕"))),
      ...legs.map((f) => h("div", { class: "flight" + (f.canceled ? " canceled" : "") },
        "✈", h("span", { class: "route" }, `${f.origin} → ${f.dest}`),
        h("span", { class: "cities" }, `${f.from.city} to ${f.to.city}`),
        h("span", {}, "· " + fmtDay(f.date) + (flightName(f) ? " · " + flightName(f) : "") + (f.canceled ? " · canceled" : "")),
        h("button", { class: "x", title: "Remove this flight", onclick: () => removeFlight(f) }, "✕"))),
    ]),
    items.length > shown.length && h("button", { class: "btn", style: "align-self:center;margin-top:10px", onclick: () => { state.showAll = true; renderTimeline(); } },
      `Show ${plural(items.length - shown.length, "older place")}`),
    !items.length && h("p", { class: "hint", style: "text-align:center;padding:12px" }, "Your places and flights will show up here."));
}

/* ---------- actions ---------- */
async function load() {
  Object.assign(state, await api("GET", `state?today=${todayISO()}`));
  render();
}

async function upload(file) {
  if (!file) return;
  try {
    const r = await api("POST", `import?today=${todayISO()}`, await file.text(), "text/csv");
    toast(`Added ${plural(r.added, "flight")}` + (r.updated ? `, updated ${r.updated}` : "") + (r.skipped ? ` · skipped ${plural(r.skipped, "row")} without airports` : ""));
    state.year = null;
    await load();
  } catch (err) { toast(err.message); }
}

async function removeFlight(f) {
  const msg = f.source === "flighty"
    ? `Remove ${f.origin} → ${f.dest} on ${fmtDay(f.date, true)}? It comes back if you upload a Flighty file that has it.`
    : `Remove ${f.origin} → ${f.dest} on ${fmtDay(f.date, true)}?`;
  if (!confirm(msg)) return;
  await api("DELETE", `flights/${f.id}`);
  await load();
}

async function removeStay(st) {
  if (!confirm(`Remove ${st.city}, ${fmtDay(st.start_date, true)}${st.end_date ? " – " + fmtDay(st.end_date, true) : ""}?`)) return;
  await api("DELETE", `stays/${st.id}`);
  await load();
}

/* ---------- ask Claude (only when the server has an API key) ---------- */
async function setupAI() {
  const { enabled } = await api("GET", "ai").catch(() => ({}));
  state.ai = Boolean(enabled);
  $("#ask").hidden = !state.ai;
  $("#itinerary-tab").hidden = !state.ai;
}

// Paste an itinerary: first click reads it, second adds the flights you left ticked.
function resetItinerary() {
  state.found = null;
  fill($("#itinerary-flights"));
  if (state.addKind === "itinerary") $("#add-submit").textContent = "Read it";
}

function showFound() {
  const list = state.found;
  fill($("#itinerary-flights"),
    !list.length && h("p", { class: "hint" }, "No flights found in that."),
    list.map((f, i) => h("label", {},
      h("input", { type: "checkbox", "data-i": i, checked: f.ok && !f.exists, disabled: !f.ok, onchange: countFound }),
      h("b", {}, `${f.from || "?"} → ${f.to || "?"}`),
      h("span", { class: "muted" }, [
        f.from_city && f.to_city ? `${f.from_city} to ${f.to_city}` : "unknown airport",
        f.date ? fmtDay(f.date, true) : "no date",
        f.arr_date && f.arr_date !== f.date ? `lands ${fmtDay(f.arr_date, true)}` : null,
        f.flight || null,
        f.exists ? "already here" : null,
      ].filter(Boolean).join(" · ")))));
  countFound();
}

function countFound() {
  const n = $("#itinerary-flights").querySelectorAll("input:checked").length;
  $("#add-submit").textContent = n ? `Add ${plural(n, "flight")}` : "Add";
  $("#add-submit").disabled = !n;
}

async function submitItinerary(v) {
  if (!state.found) {
    if (!v.itinerary.trim()) return toast("Paste an itinerary first.");
    $("#add-submit").disabled = true;
    $("#add-submit").textContent = "Reading…";
    try {
      state.found = (await api("POST", `itinerary?today=${todayISO()}`, { text: v.itinerary })).flights;
      showFound();
    } catch (err) {
      toast(err.message);
      resetItinerary();
    } finally {
      if (!state.found?.length) { state.found = null; $("#add-submit").disabled = false; $("#add-submit").textContent = "Read it"; }
    }
    return false;
  }
  const picked = [...$("#itinerary-flights").querySelectorAll("input:checked")].map((c) => state.found[c.dataset.i]);
  for (const f of picked) await api("POST", "flights", { date: f.date, from: f.from, to: f.to, flight: f.flight, arr_date: f.arr_date });
  toast(`Added ${plural(picked.length, "flight")}`);
  return true;
}

$("#ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("#question").value.trim();
  const out = $("#ask-answer"), btn = e.target.querySelector("button");
  if (!q) return;
  out.hidden = false;
  out.className = "ask-answer muted";
  out.textContent = "Thinking…";
  btn.disabled = true;
  try {
    const r = await api("POST", `ask?today=${todayISO()}`, { question: q });
    out.className = "ask-answer";
    out.textContent = r.answer;
  } catch (err) {
    out.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

/* ---------- wiring ---------- */
$("#file").addEventListener("change", (e) => { upload(e.target.files[0]); e.target.value = ""; });
$("#when").addEventListener("change", renderLookup);
$("#prev-year").addEventListener("click", () => { state.year--; renderYear(); });
$("#next-year").addEventListener("click", () => { state.year++; renderYear(); });

const form = $("#add");
function setKind(kind) {
  state.addKind = kind;
  form.querySelectorAll(".seg button").forEach((b) => b.classList.toggle("on", b.dataset.kind === kind));
  form.querySelectorAll(".fields").forEach((f) => (f.hidden = f.dataset.for !== kind));
  form.querySelectorAll(".fields input").forEach((i) => (i.required = i.closest(".fields").dataset.for === kind && ["city", "start_date", "date", "from", "to"].includes(i.name)));
  $("#add-submit").disabled = false;
  $("#add-submit").textContent = "Add";
  resetItinerary();
}
form.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => setKind(b.dataset.kind)));
$("#show-add").addEventListener("click", () => { form.hidden = !form.hidden; if (!form.hidden) form.querySelector(".fields:not([hidden]) :is(input, textarea)").focus(); });
$("#cancel-add").addEventListener("click", () => { form.hidden = true; form.reset(); setKind(state.addKind); });
form.elements.itinerary.addEventListener("input", () => { if (state.found) { resetItinerary(); $("#add-submit").disabled = false; } });
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = Object.fromEntries(new FormData(form));
  try {
    if (state.addKind === "itinerary") { if (!(await submitItinerary(v))) return; }
    else if (state.addKind === "stay") await api("POST", "stays", { city: v.city, country: v.country, start_date: v.start_date, end_date: v.end_date || null });
    else await api("POST", "flights", { date: v.date, from: v.from, to: v.to, flight: v.flight });
    if (state.addKind !== "itinerary") toast("Added");
    form.reset();
    form.hidden = true;
    setKind(state.addKind);
    await load();
  } catch (err) { toast(err.message); }
});
setKind("stay");

// Drop a CSV anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
addEventListener("dragenter", (e) => { if (hasFiles(e)) { dragDepth++; $("#drop").hidden = false; } });
addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("#drop").hidden = true; } });
addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("#drop").hidden = true;
  upload(e.dataTransfer.files[0]);
});

load().catch((err) => toast(err.message));
setupAI();
