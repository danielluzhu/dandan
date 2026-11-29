import { Database } from "bun:sqlite";
import AIRPORTS from "./airports.json";
import { aiEnabled, ask, aiErrorResponse } from "../lib/claude.js";

const PORT = Number(process.env.DANABOUTS_PORT || 4040);
const PUBLIC_DIR = new URL("./public/", import.meta.url);
const DB_PATH = process.env.DANABOUTS_DB || new URL("../data/danabouts.db", import.meta.url).pathname;

const db = new Database(DB_PATH, { create: true });
db.exec("PRAGMA journal_mode = WAL;");
db.exec(`
  -- Only what places you need: no confirmation codes, seats or notes from the export.
  CREATE TABLE IF NOT EXISTS flights (
    id         INTEGER PRIMARY KEY,
    key        TEXT NOT NULL UNIQUE,
    date       TEXT NOT NULL,
    airline    TEXT NOT NULL DEFAULT '',
    flight     TEXT NOT NULL DEFAULT '',
    origin     TEXT NOT NULL,
    dest       TEXT NOT NULL,
    dep_at     TEXT,
    arr_at     TEXT,
    arr_date   TEXT NOT NULL,
    canceled   INTEGER NOT NULL DEFAULT 0,
    source     TEXT NOT NULL DEFAULT 'flighty',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Places you got to without flying (a drive, a train). end_date NULL: until your next flight.
  CREATE TABLE IF NOT EXISTS stays (
    id         INTEGER PRIMARY KEY,
    city       TEXT NOT NULL,
    country    TEXT NOT NULL DEFAULT '',
    start_date TEXT NOT NULL,
    end_date   TEXT,
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Where you were each day, rebuilt from flights and stays whenever either changes.
  CREATE TABLE IF NOT EXISTS days (
    date    TEXT PRIMARY KEY,
    city    TEXT NOT NULL,
    country TEXT NOT NULL DEFAULT '',
    code    TEXT,
    kind    TEXT NOT NULL,
    flights TEXT NOT NULL DEFAULT '[]'
  );
`);

class BadRequest extends Error {}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const airport = (code) => {
  const a = AIRPORTS[code];
  return a ? { code, airport: a[0], city: a[1], country: a[2] } : { code, airport: code, city: code, country: "" };
};

function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// The server runs on UTC; the page sends its own today.
const localToday = () => new Date().toISOString().slice(0, 10);

/* ---------- Flighty import ---------- */

function parseCSV(text) {
  const rows = []; let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim()));
}

// "2024-03-15", "2024-03-15T08:23", "2024-03-15 08:23:00" or "3/15/2024" → "2024-03-15".
function isoDate(s) {
  s = (s || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
}

// Flighty's export has one row per flight; its column names are matched loosely so a renamed
// column (or another app's export) still works.
const COLUMNS = {
  date: ["date", "departuredate"],
  airline: ["airline"],
  flight: ["flight", "flightnumber"],
  from: ["from", "origin", "departureairport"],
  to: ["to", "destination", "arrivalairport"],
  canceled: ["canceled", "cancelled"],
  diverted: ["divertedto"],
  dep: ["gatedepartureactual", "takeoffactual", "gatedeparturescheduled", "takeoffscheduled"],
  arr: ["gatearrivalactual", "landingactual", "gatearrivalscheduled", "landingscheduled"],
  id: ["flightflightyid", "flightyid", "id"],
};

function readFlights(text) {
  const [head, ...rows] = parseCSV(text.replace(/^﻿/, ""));
  if (!head) throw new BadRequest("That file is empty.");
  const norm = head.map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const cols = Object.fromEntries(Object.entries(COLUMNS).map(([k, names]) =>
    [k, names.map((n) => norm.indexOf(n)).filter((i) => i >= 0)]));
  if (!cols.date.length || !cols.from.length || !cols.to.length)
    throw new BadRequest("That doesn't look like a Flighty export — it needs Date, From and To columns.");

  const get = (r, k) => cols[k].map((i) => (r[i] || "").trim()).find(Boolean) || "";
  const out = [], bad = [];
  rows.forEach((r, n) => {
    const date = isoDate(get(r, "date"));
    const origin = get(r, "from").toUpperCase(), planned = get(r, "to").toUpperCase();
    const diverted = get(r, "diverted").toUpperCase();
    if (!date || !/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(planned)) return bad.push(n + 2);
    const dest = /^[A-Z]{3}$/.test(diverted) ? diverted : planned;
    const airline = get(r, "airline"), flight = get(r, "flight");
    const dep = get(r, "dep") || null, arr = get(r, "arr") || null;
    const id = get(r, "id");
    out.push({
      key: id ? "flighty:" + id : ["row", date, airline, flight, origin, planned].join("|"),
      date, airline, flight, origin, dest, planned, dep_at: dep, arr_at: arr,
      // A flight that lands after midnight puts you there the next day.
      arr_date: (arr && isoDate(arr)) || date,
      canceled: /^(true|yes|1)$/i.test(get(r, "canceled")) ? 1 : 0,
    });
  });
  return { flights: out, bad };
}

function importFlights(text) {
  const { flights, bad } = readFlights(text);
  const existing = db.query("SELECT key FROM flights");
  const known = new Set(existing.all().map((r) => r.key));
  const upsert = db.query(`INSERT INTO flights (key, date, airline, flight, origin, dest, dep_at, arr_at, arr_date, canceled)
    VALUES ($key, $date, $airline, $flight, $origin, $dest, $dep_at, $arr_at, $arr_date, $canceled)
    ON CONFLICT(key) DO UPDATE SET date = $date, airline = $airline, flight = $flight, origin = $origin, dest = $dest,
      dep_at = $dep_at, arr_at = $arr_at, arr_date = $arr_date, canceled = $canceled`);
  // A flight you added by hand before Flighty had it: the Flighty one replaces it.
  const dropManual = db.query("DELETE FROM flights WHERE source = 'manual' AND date = ? AND origin = ? AND dest IN (?, ?)");
  let added = 0, updated = 0;
  db.transaction(() => {
    for (const { planned, ...f } of flights) {
      if (!known.has(f.key) && !f.canceled) dropManual.run(f.date, f.origin, f.dest, planned);
      upsert.run(Object.fromEntries(Object.entries(f).map(([k, v]) => ["$" + k, v])));
      known.has(f.key) ? updated++ : added++;
      known.add(f.key);
    }
  })();
  return { added, updated, skipped: bad.length, skippedRows: bad.slice(0, 10) };
}

/* ---------- the day-by-day record ---------- */

/* Each day is where you went to sleep: the last flight that landed by then, unless a stay you
   added covers it. Stays end on their end date, or — without one — the day before your next
   flight out lands. */
// Flighty's times are each airport's local time, so they can't be compared across airports
// (SYD 10:00 → LAX lands 06:00 the same day, before a MEL → SYD that landed at 07:30). Put flights
// in the order they were flown instead: departure time moved to rough UTC by the airport's
// longitude (15° an hour) — close enough to order flights a few hours apart.
function flownAt(f) {
  const lon = AIRPORTS[f.origin]?.[4] ?? 0;
  const local = Date.parse((f.dep_at && /T\d{2}:\d{2}/.test(f.dep_at) ? f.dep_at.slice(0, 16) : f.date + "T12:00") + "Z");
  return local - Math.round(lon / 15) * 3600e3;
}

function rebuildDays(today = localToday()) {
  const flights = db.query("SELECT * FROM flights WHERE canceled = 0 ORDER BY arr_date, id").all()
    .map((f) => ({ ...f, t: flownAt(f) }));
  const stays = db.query("SELECT * FROM stays ORDER BY created_at, id").all();
  const departures = db.query("SELECT date, MIN(arr_date) AS arr_date FROM flights WHERE canceled = 0 GROUP BY date ORDER BY date").all();

  const starts = [...flights.map((f) => f.date), ...stays.map((s) => s.start_date)].sort();
  const rows = [];
  if (starts.length) {
    const ends = [today, ...flights.map((f) => f.arr_date), ...stays.map((s) => s.end_date || s.start_date)].sort();
    const last = ends[ends.length - 1];
    // An open-ended stay lasts until the next flight out lands: through the day it leaves if
    // that's an overnight flight (you didn't sleep back where you were before the stay).
    const stayEnd = (s) => {
      if (s.end_date) return s.end_date;
      const next = departures.find((f) => f.date > s.start_date);
      return next ? addDays(next.arr_date, -1) : last;
    };
    const leaving = new Map();
    for (const f of db.query("SELECT id, date FROM flights WHERE canceled = 0 ORDER BY COALESCE(dep_at, ''), id").all())
      leaving.set(f.date, [...(leaving.get(f.date) || []), f.id]);

    // Before anything has landed, you're wherever your first flight leaves from.
    const first = db.query("SELECT origin, date FROM flights WHERE canceled = 0 ORDER BY date, COALESCE(dep_at, ''), id LIMIT 1").get();
    let i = 0, here = null, latest = null;
    for (let d = starts[0]; d <= last; d = addDays(d, 1)) {
      if (!here && first && first.date <= d) here = airport(first.origin);
      // Of the flights landed by today, the one flown last is where you are.
      let moved = false;
      for (; i < flights.length && flights[i].arr_date <= d; i++)
        if (!latest || flights[i].t >= latest.t) { latest = flights[i]; moved = true; }
      if (moved) here = airport(latest.dest);
      const stay = stays.filter((s) => s.start_date <= d && d <= stayEnd(s)).pop();
      const place = stay ? { code: null, city: stay.city, country: stay.country } : here;
      if (!place) continue;
      const out = leaving.get(d) || [];
      rows.push([d, place.city, place.country, place.code, stay ? "stay" : out.length ? "flight" : "auto", JSON.stringify(out)]);
    }
  }
  const insert = db.query("INSERT INTO days (date, city, country, code, kind, flights) VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    db.exec("DELETE FROM days");
    for (const r of rows) insert.run(...r);
  })();
}

// The days table only changes when flights or stays do (or the page's today moves on), so it's
// rebuilt only then: on a write here, or a commit from another connection (sqlite3 by hand).
let writes = 0, builtFor = null;
const dataVersion = db.query("PRAGMA data_version");
function ensureDays(today) {
  const key = `${writes}|${dataVersion.get().data_version}|${today}`;
  if (key === builtFor) return false;
  rebuildDays(today);
  builtFor = key;
  return true;
}

// Gzipped, with an ETag so an unchanged answer is a 304.
function send(req, body, type, cacheControl = "no-cache") {
  const data = typeof body === "string" ? Buffer.from(body) : body;
  const etag = body.etag || `W/"${Bun.hash(data).toString(36)}"`;
  const headers = { "content-type": type, "cache-control": cacheControl, etag, vary: "accept-encoding" };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  if (data.length > 1024 && /\bgzip\b/.test(req.headers.get("accept-encoding") || ""))
    return new Response(body.gz || Bun.gzipSync(data), { headers: { ...headers, "content-encoding": "gzip" } });
  return new Response(data, { headers });
}

// The whole /api/state answer, kept until the days are rebuilt.
let stateCache = null;
function stateBody(today) {
  ensureDays(today);
  if (stateCache?.key === builtFor) return stateCache.body;
  const data = Buffer.from(JSON.stringify(state(today)));
  const body = Object.assign(data, { etag: `W/"${Bun.hash(data).toString(36)}"`, gz: Bun.gzipSync(data) });
  stateCache = { key: builtFor, body };
  return body;
}

function state(today) {
  ensureDays(today);
  const flights = db.query("SELECT id, date, airline, flight, origin, dest, dep_at, arr_at, arr_date, canceled, source FROM flights ORDER BY date, COALESCE(dep_at, ''), id").all()
    .map((f) => ({ ...f, from: airport(f.origin), to: airport(f.dest) }));
  const days = db.query("SELECT * FROM days ORDER BY date").all().map((d) => ({ ...d, flights: JSON.parse(d.flights) }));
  return { flights, stays: db.query("SELECT * FROM stays ORDER BY start_date").all(), days };
}

function cleanStay(b) {
  let city = String(b.city || "").trim().slice(0, 100), country = String(b.country || "").trim().slice(0, 100);
  // An airport code is enough: "LAX" → Los Angeles, United States.
  if (/^[A-Za-z]{3}$/.test(city) && AIRPORTS[city.toUpperCase()] && !country) ({ city, country } = airport(city.toUpperCase()));
  if (!city) throw new BadRequest("Where were you?");
  if (!DATE_RE.test(b.start_date || "")) throw new BadRequest("Pick the day you got there.");
  const end = b.end_date || null;
  if (end && (!DATE_RE.test(end) || end < b.start_date)) throw new BadRequest("The last day can't be before the first.");
  return { city, country, start_date: b.start_date, end_date: end, note: String(b.note || "").slice(0, 500) };
}

function addFlight(b) {
  const origin = String(b.from || "").trim().toUpperCase(), dest = String(b.to || "").trim().toUpperCase();
  if (!DATE_RE.test(b.date || "")) throw new BadRequest("Pick the flight's date.");
  for (const c of [origin, dest]) if (!AIRPORTS[c]) throw new BadRequest(`“${c || "?"}” isn't an airport code I know.`);
  const arr_date = DATE_RE.test(b.arr_date || "") && b.arr_date >= b.date ? b.arr_date : b.date;
  const flight = String(b.flight || "").trim().slice(0, 20);
  return db.query(`INSERT INTO flights (key, date, flight, origin, dest, arr_date, source) VALUES (?, ?, ?, ?, ?, ?, 'manual') RETURNING id`)
    .get(`manual:${crypto.randomUUID()}`, b.date, flight, origin, dest, arr_date);
}

/* ---------- HTTP ---------- */

/* ---------- AI: ask about your travels ---------- */

// The record in a few thousand tokens: each stretch in one place, days per country and city per
// year, and the flights — not the ~1,400 day rows.
function travelSummary(today) {
  ensureDays(today);
  const days = db.query("SELECT date, city, country, kind FROM days ORDER BY date").all();
  if (!days.length) return null;
  const stretches = [];
  for (const d of days) {
    const s = stretches[stretches.length - 1];
    if (s && s.city === d.city && s.country === d.country && addDays(s.end, 1) === d.date) { s.end = d.date; s.n++; s.added ||= d.kind === "stay"; }
    else stretches.push({ start: d.date, end: d.date, n: 1, city: d.city, country: d.country, added: d.kind === "stay" });
  }
  const years = new Map();
  for (const d of days) {
    if (d.date > today) break;
    const y = d.date.slice(0, 4);
    if (!years.has(y)) years.set(y, { countries: new Map(), cities: new Map() });
    const t = years.get(y), place = `${d.city}, ${d.country || "?"}`;
    t.countries.set(d.country || "Unknown", (t.countries.get(d.country || "Unknown") || 0) + 1);
    t.cities.set(place, (t.cities.get(place) || 0) + 1);
  }
  const list = (m) => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join("; ");
  const flights = db.query("SELECT date, origin, dest, airline, flight, canceled FROM flights ORDER BY date, COALESCE(dep_at, ''), id").all();
  return [
    `Today is ${today}. The record runs ${days[0].date} to ${days[days.length - 1].date}; days after today are planned from booked flights.`,
    `Each day counts where the user went to sleep (on the day of an overnight flight, where it left from).`,
    ``,
    `STRETCHES (first..last day, number of days, place; "added" = entered by hand, "planned" = after today):`,
    ...stretches.map((s) => `${s.start}..${s.end} ${s.n}d ${s.city}, ${s.country || "?"}${s.added ? " (added)" : ""}${s.start > today ? " (planned)" : ""}`),
    ``,
    `DAYS PER YEAR, up to today — by country:`,
    ...[...years].map(([y, t]) => `${y}: ${list(t.countries)}`),
    ``,
    `DAYS PER YEAR, up to today — by city:`,
    ...[...years].map(([y, t]) => `${y}: ${list(t.cities)}`),
    ``,
    `FLIGHTS (departure date, route, flight):`,
    ...flights.map((f) => `${f.date} ${f.origin}-${f.dest} (${airport(f.origin).city} to ${airport(f.dest).city})${f.airline || f.flight ? " " + [f.airline, f.flight].filter(Boolean).join(" ") : ""}${f.canceled ? " CANCELED" : ""}`),
  ].join("\n");
}

const ASK_SYSTEM = `You answer questions about one person's travel history — where they were each day — from the record they keep in their own app, given below. Answer in one to three short sentences, leading with the number or date asked for; add a brief breakdown only when it helps (e.g. per country). Use the per-year totals for day counts and add them up carefully; for ranges that don't match a whole year, count from the stretches (both first and last day are included). Use ordinary geography for regions like "Europe" or "Asia", and say which countries you counted. If the record can't answer the question, say what's missing. Speak to the user as "you". Plain text, no markdown headings.`;

async function askTravel(question, today) {
  const summary = travelSummary(today);
  if (!summary) throw new BadRequest("Upload your flights first.");
  return ask({
    // The record is the same for every question until it changes, so it's cached.
    system: [{ type: "text", text: ASK_SYSTEM }, { type: "text", text: summary, cache_control: { type: "ephemeral" } }],
    prompt: question,
    effort: "medium",
    maxTokens: 4000,
  });
}

/* ---------- AI: read a pasted itinerary ---------- */

const ITINERARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["flights"],
  properties: {
    flights: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["date", "from", "to", "flight", "arr_date"],
        properties: {
          date: { type: "string", description: "local departure date, YYYY-MM-DD" },
          from: { type: "string", description: "departure airport IATA code, e.g. SFO" },
          to: { type: "string", description: "arrival airport IATA code" },
          flight: { type: "string", description: "airline code and number, e.g. UA 857; empty if unknown" },
          arr_date: { type: "string", description: "local arrival date, YYYY-MM-DD (later than date for overnight flights)" },
        },
      },
    },
  },
};

// Pasted confirmation email / itinerary → the flights in it, for the page to confirm.
async function readItinerary(text, today) {
  const { flights } = await ask({
    system: `You pull the flights out of a pasted travel itinerary or booking confirmation, one entry per flight leg in the order flown. Use the local departure and arrival dates as printed. Give airports as 3-letter IATA codes (work them out from city or airport names if needed). If a year isn't given, pick the one that puts the trip nearest after ${today}. Skip anything that isn't a flight (hotels, trains, cars). If there are no flights, return an empty list.`,
    prompt: text,
    schema: ITINERARY_SCHEMA,
  });
  const have = db.query("SELECT 1 FROM flights WHERE date = ? AND origin = ? AND dest = ? AND canceled = 0 LIMIT 1");
  return flights.map((f) => {
    const from = String(f.from || "").trim().toUpperCase(), to = String(f.to || "").trim().toUpperCase();
    const date = DATE_RE.test(f.date) ? f.date : "";
    return {
      date, from, to, flight: String(f.flight || "").trim().slice(0, 20),
      arr_date: DATE_RE.test(f.arr_date) && f.arr_date >= date ? f.arr_date : date,
      from_city: AIRPORTS[from]?.[1] || null, to_city: AIRPORTS[to]?.[1] || null,
      ok: Boolean(date && AIRPORTS[from] && AIRPORTS[to]),
      exists: Boolean(date && have.get(date, from, to)),
    };
  });
}

async function api(req, url) {
  const m = req.method, p = url.pathname.slice(5);
  const today = DATE_RE.test(url.searchParams.get("today") || "") ? url.searchParams.get("today") : localToday();
  const body = () => req.json().catch(() => { throw new BadRequest("Bad JSON"); });
  let mm;

  if (p === "state" && m === "GET") return send(req, stateBody(today), "application/json");
  // Whether the AI parts of the page show — they appear once ANTHROPIC_API_KEY is in /workspace/.env.
  if (p === "ai" && m === "GET") return json({ enabled: aiEnabled() });
  if (p === "ask" && m === "POST") {
    const question = String((await body()).question || "").trim().slice(0, 500);
    if (!question) throw new BadRequest("Ask a question.");
    try {
      return json({ answer: await askTravel(question, today) });
    } catch (err) {
      if (err instanceof BadRequest) throw err;
      return aiErrorResponse(err);
    }
  }
  if (p === "where" && m === "GET") {
    const date = url.searchParams.get("date") || today;
    ensureDays(today);
    const d = db.query("SELECT * FROM days WHERE date = ?").get(date);
    return json(d ? { ...d, flights: JSON.parse(d.flights) } : { date, city: null });
  }
  if (p === "itinerary" && m === "POST") {
    const text = String((await body()).text || "").trim();
    if (!text) throw new BadRequest("Paste an itinerary first.");
    if (text.length > 50_000) throw new BadRequest("That's too long — paste just the itinerary part.");
    try {
      return json({ flights: await readItinerary(text, today) });
    } catch (err) {
      return aiErrorResponse(err);
    }
  }
  if (p === "import" && m === "POST") {
    const text = await req.text();
    if (text.length > 20_000_000) throw new BadRequest("That file is too big.");
    return json(importFlights(text));
  }
  if (p === "flights" && m === "POST") return json(addFlight(await body()));
  if ((mm = p.match(/^flights\/(\d+)$/)) && m === "DELETE") {
    db.query("DELETE FROM flights WHERE id = ?").run(Number(mm[1]));
    return json({ ok: true });
  }
  if (p === "stays" && m === "POST") {
    const s = cleanStay(await body());
    return json(db.query("INSERT INTO stays (city, country, start_date, end_date, note) VALUES ($city, $country, $start_date, $end_date, $note) RETURNING *")
      .get(Object.fromEntries(Object.entries(s).map(([k, v]) => ["$" + k, v]))));
  }
  if ((mm = p.match(/^stays\/(\d+)$/)) && m === "DELETE") {
    db.query("DELETE FROM stays WHERE id = ?").run(Number(mm[1]));
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

// Page files, read and gzipped once per change on disk.
const statics = new Map();
async function staticBody(path, file) {
  const hit = statics.get(path);
  if (hit?.mtime === file.lastModified) return hit.body;
  const data = Buffer.from(await file.arrayBuffer());
  const body = Object.assign(data, { etag: `W/"${Bun.hash(data).toString(36)}"`, gz: Bun.gzipSync(data) });
  statics.set(path, { mtime: file.lastModified, body });
  return body;
}

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await api(req, url);
      } catch (err) {
        if (err instanceof BadRequest) return json({ error: err.message }, 400);
        console.error(err);
        return json({ error: "Server error" }, 500);
      } finally {
        if (req.method !== "GET") writes++;
      }
    }

    const path = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    if (path.includes("..")) return new Response("Not found", { status: 404 });
    const file = Bun.file(new URL(path, PUBLIC_DIR));
    if (!(await file.exists())) return new Response("Not found", { status: 404 });
    return send(req, await staticBody(path, file), file.type);
  },
});

console.log(`danabouts listening on http://localhost:${server.port}`);
