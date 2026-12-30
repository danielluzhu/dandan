// Kitten sitting sign-up: the page, its photos, and a shared reservation list anyone can edit.
import { Database } from "bun:sqlite";
import { aiEnabled, ask, aiErrorResponse } from "../lib/claude.js";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";

const PORT = Number(process.env.KITTEN_PORT || 3333);
const PAGE = new URL("./index.html", import.meta.url).pathname;
const PHOTO_DIR = new URL("./photos/", import.meta.url).pathname;
const DB_PATH = new URL("../data/kitten.db", import.meta.url).pathname;
// Photos visitors upload; kept out of git with the rest of data/.
const UPLOAD_DIR = new URL("../data/kitten-photos/", import.meta.url).pathname;
mkdirSync(UPLOAD_DIR, { recursive: true });
// Display-size copies of photos and uploads (see variant()); safe to delete, they're remade on demand.
const VARIANT_DIR = new URL("../data/kitten-cache/", import.meta.url).pathname;
mkdirSync(VARIANT_DIR, { recursive: true });

// Rough time of day a sitter plans to come; the page shows these in this order.
const TIMES = ["Morning", "Midday", "Afternoon", "Evening", "Flexible"];

const db = new Database(DB_PATH, { create: true });
db.run("PRAGMA journal_mode = WAL");
// Any number of sitters per day, each with a rough time of day.
db.run(`CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,             -- 'YYYY-MM-DD'
  name TEXT NOT NULL,
  time TEXT NOT NULL DEFAULT 'Flexible',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.run(`CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',  -- who uploaded it, if they said
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// Photos for a spot on the page (e.g. where the vacuum is) rather than the gallery; '' means gallery.
if (!db.query("SELECT 1 FROM pragma_table_info('photos') WHERE name = 'slot'").get())
  db.run("ALTER TABLE photos ADD COLUMN slot TEXT NOT NULL DEFAULT ''");
const SLOTS = ["", "vacuum"];

// Sign-offs for recurring chores (replace the water, empty the bin...): who did it, and on which day.
db.run(`CREATE TABLE IF NOT EXISTS chores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL,             -- task id from the page's care config
  date TEXT NOT NULL,             -- 'YYYY-MM-DD'
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// Comments on photos; a reply points at the comment it answers through parent.
db.run(`CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  photo TEXT NOT NULL,            -- file name: a gallery-*.jpg in photos/ or an uploaded up-*.jpg
  parent INTEGER,                 -- comment being replied to; NULL for a comment on the photo itself
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// AI calls per visitor per day (San Francisco date), so a public page can't run up the bill.
db.run(`CREATE TABLE IF NOT EXISTS ai_usage (
  day TEXT NOT NULL,
  ip TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, ip)
)`);
// Past seasons (trips). The current one is `trip` in the page config; its rows have season 0.
// Archiving (archive-season.js) files the current rows under a new row here, read-only from then on.
db.run(`CREATE TABLE IF NOT EXISTS seasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start TEXT NOT NULL,            -- 'YYYY-MM-DD'
  end TEXT NOT NULL,
  archived_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// Slot photos (where the vacuum is) aren't about one trip, so they stay season 0 for good.
for (const t of ["reservations", "chores", "photos", "comments"])
  if (!db.query(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'season'`).get())
    db.run(`ALTER TABLE ${t} ADD COLUMN season INTEGER NOT NULL DEFAULT 0`);
// The first version allowed one sitter per day in `claims`; carry those over once.
if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'claims'").get()) {
  db.transaction(() => {
    db.run(`INSERT INTO reservations (date, name, time, created_at, updated_at)
      SELECT substr(slot, 1, 10), name, 'Flexible', updated_at, updated_at FROM claims`);
    db.run("DROP TABLE claims");
  })();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A real calendar day ('2026-02-31' and '2026-13-01' are not).
function isDay(d) {
  if (typeof d !== "string" || !DATE_RE.test(d)) return false;
  const t = new Date(d + "T00:00:00Z");
  return !isNaN(t) && t.toISOString().slice(0, 10) === d;
}
// Today in San Francisco, like the page.
const todaySF = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
const TASK_RE = /^[a-z0-9-]{1,40}$/;
const PHOTO_RE = /^[a-z0-9_-]+\.(jpe?g|png|webp)$/i;
const ICONS = {
  "/favicon.svg": "image/svg+xml",
  "/favicon.ico": "image/x-icon",
  "/apple-touch-icon.png": "image/png",
};

// Removes a comment and every reply under it.
function deleteThread(id) {
  db.query(`WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT c.id FROM comments c JOIN t ON c.parent = t.id)
    DELETE FROM comments WHERE id IN (SELECT id FROM t)`).run(id);
}
// Whether a photo can be commented on: one of Dan's gallery photos, or a visitor's upload.
function photoExists(f) {
  if (UPLOAD_RE.test(f)) return !!db.query("SELECT 1 FROM photos WHERE file = ? AND season = 0").get(f);
  if (!PHOTO_RE.test(f) || !/^gallery-/.test(f)) return false;
  try { return readdirSync(PHOTO_DIR).includes(f); } catch { return false; }
}

const json = (body, status = 200) => Response.json(body, { status });

// ?w=N on a photo or upload serves a copy at most N pixels wide (WebP when the browser takes it,
// else JPEG), so a 2000px original isn't downloaded into a 230px card. Made once, then cached.
const WIDTHS = [240, 480, 720, 960, 1440];
const making = new Map();
async function variant(req, dir, f, w, cache) {
  const webp = /image\/webp/.test(req.headers.get("accept") || "");
  const out = await makeVariant(dir, f, w, webp);
  if (!out) return null;
  const res = await serveFile(req, out, cache, webp ? "image/webp" : "image/jpeg");
  res.headers.set("Vary", "Accept");
  return res;
}
// Path of the cached copy of dir/f at width w, making it first if needed; null if it can't be made.
async function makeVariant(dir, f, w, webp) {
  const src = Bun.file(dir + f);
  if (!WIDTHS.includes(w) || !(await src.exists())) return null;
  const out = `${VARIANT_DIR}${f}.${Math.floor(src.lastModified).toString(36)}.${w}.${webp ? "webp" : "jpg"}`;
  if (!(await Bun.file(out).exists())) {
    if (!making.has(out)) making.set(out, (async () => {
      const tmp = `${out}.${process.pid}.tmp`;
      const fmt = sniff(new Uint8Array(await src.slice(0, 16).arrayBuffer()));
      if (!fmt) return false;
      const proc = Bun.spawn(["convert", `${fmt}:${dir + f}[0]`, "-auto-orient", "-resize", `${w}x>`, "-strip", "-quality", "80",
        ...(webp ? [] : ["-interlace", "JPEG"]), `${webp ? "webp" : "jpeg"}:${tmp}`], { stdout: "ignore", stderr: "ignore" });
      const ok = (await proc.exited) === 0;
      if (ok) renameSync(tmp, out); else rmSync(tmp, { force: true });
      return ok;
    })().finally(() => making.delete(out)));
    if (!(await making.get(out))) return null;
  }
  return out;
}
// Drop the cached copies of a removed upload.
function dropVariants(f) {
  const base = f + ".";
  try { for (const v of readdirSync(VARIANT_DIR)) if (v.startsWith(base)) rmSync(VARIANT_DIR + v, { force: true }); } catch {}
}

// ---- AI helpers (hidden on the page until ANTHROPIC_API_KEY is in /workspace/.env) ----
const AI_PER_IP = 30, AI_PER_DAY = 300;
// The visitor's address: the proxy in front of this server appends it to X-Forwarded-For.
function clientIP(req, server) {
  const fwd = (req.headers.get("x-forwarded-for") || "").split(",").map((x) => x.trim()).filter(Boolean);
  return fwd.at(-1) || server.requestIP(req)?.address || "unknown";
}
// Counts one AI call against today's caps; false once this visitor (or everyone together) is out.
function aiAllowed(ip) {
  const day = todaySF();
  return db.transaction(() => {
    const total = db.query("SELECT coalesce(sum(n), 0) AS t FROM ai_usage WHERE day = ?").get(day).t;
    const mine = db.query("SELECT n FROM ai_usage WHERE day = ? AND ip = ?").get(day, ip)?.n ?? 0;
    if (total >= AI_PER_DAY || mine >= AI_PER_IP) return false;
    db.query(`INSERT INTO ai_usage (day, ip, n) VALUES (?, ?, 1)
      ON CONFLICT (day, ip) DO UPDATE SET n = n + 1`).run(day, ip);
    return true;
  })();
}
// The page's config JSON (kitten names and looks, care instructions).
async function pageConfig() {
  const m = /<script id="state" type="application\/json">([\s\S]*?)<\/script>/.exec(await Bun.file(PAGE).text());
  return m ? JSON.parse(m[1]) : {};
}
// The care instructions on the page (the JSON in index.html), minus contact details, plus how
// recently each chore was signed off. Long digit runs are dropped in case a code ever lands in a note.
async function careBrief() {
  const { contact, ...rest } = await pageConfig();
  const last = {};
  for (const c of db.query("SELECT task, max(date) AS date FROM chores WHERE season = 0 GROUP BY task").all()) last[c.task] = c.date;
  const brief = {
    ...rest,
    visit: [
      "A visit is 20-30 minutes.",
      "Wet food: one can a day, shared by all three, with some boiling water stirred in.",
      "Check the feeder, fountain and litter box; refill or empty as needed, and tap Done on the page.",
      "5 minutes with each kitty: play and pets. Gently touch her belly and paws.",
      "Make sure everyone is comfortable in the room. Scan the room for anything knocked over or risky. Zip the door closed behind you, and lock the front door on the way out.",
      "The vacuum is at the foot of the stairs. The kittens' room is on the main floor by the kitchen, behind the temporary wall and zipper door. The camera in their room records while the owners are away.",
    ],
    choresLastSignedOff: last,
    todayInSanFrancisco: todaySF(),
  };
  return JSON.stringify(brief, null, 1).replace(/\d[\d\s-]{4,}\d/g, (x) => (/^\d{4}-\d{2}-\d{2}$/.test(x) ? x : "[number removed]"));
}

// The page and the JSON API change with every edit, so the browser revalidates each time
// (cheap: a 304 when nothing changed) and gets the body gzipped, roughly a quarter of the size.
async function finish(req, res) {
  const type = res.headers.get("content-type") || "";
  if (req.method !== "GET" || res.status !== 200 || !/^(text\/html|application\/json)/.test(type)) return res;
  const body = new Uint8Array(await res.arrayBuffer());
  const etag = `W/"${Bun.hash(body).toString(36)}"`;
  const headers = { "Content-Type": type, "Cache-Control": "no-cache", ETag: etag, Vary: "Accept-Encoding" };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  if (body.length > 1024 && /\bgzip\b/.test(req.headers.get("accept-encoding") || ""))
    return new Response(Bun.gzipSync(body), { headers: { ...headers, "Content-Encoding": "gzip" } });
  return new Response(body, { headers });
}

// A file on disk with Cache-Control and an ETag, answering 304 when the browser already has it.
async function serveFile(req, path, cache, type) {
  const file = Bun.file(path);
  if (!(await file.exists())) return new Response("Not found", { status: 404 });
  const etag = `W/"${file.size.toString(36)}-${Math.floor(file.lastModified).toString(36)}"`;
  const headers = { "Cache-Control": cache, ETag: etag, "Content-Type": type || file.type };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(file, { headers });
}
// A file name from the URL; a malformed %-escape (e.g. "%E0%A4%A") is just a missing file, not a crash.
function fileParam(pathname, prefix) {
  try { return decodeURIComponent(pathname.slice(prefix.length)); } catch { return ""; }
}

// Everything the page shows for one season: 0 is the current one, anything else a past one
// (read-only, with its own dates). Slot photos are shared by every season.
function state(season = 0) {
  const reservations = db.query("SELECT id, date, name, time FROM reservations WHERE season = ? ORDER BY date, id").all(season);
  let photos = [];
  try { photos = readdirSync(PHOTO_DIR).filter((f) => PHOTO_RE.test(f)); } catch {}
  const uploads = db.query("SELECT id, file, name, slot FROM photos WHERE season = ? OR slot != '' ORDER BY id").all(season);
  const chores = db.query("SELECT id, task, date, name FROM chores WHERE season = ? ORDER BY date DESC, id DESC").all(season);
  const comments = db.query("SELECT id, photo, parent, name, body, created_at FROM comments WHERE season = ? ORDER BY id").all(season);
  const seasons = db.query("SELECT id, start, end FROM seasons ORDER BY start DESC").all();
  const past = season ? seasons.find((s) => s.id === season) : null;
  return { reservations, times: TIMES, photos, uploads, chores, comments, seasons,
    ...(past ? { season: past.id, trip: { start: past.start, end: past.end } } : {}), ai: !past && aiEnabled() };
}
// ?season=N from the URL: a past season's id, or 0 (current) for anything else.
function seasonParam(url) {
  const n = Number(url.searchParams.get("season"));
  return Number.isInteger(n) && n > 0 && db.query("SELECT 1 FROM seasons WHERE id = ?").get(n) ? n : 0;
}

// Validates a reservation body; returns { name, time } or an error code.
async function readReservation(req) {
  const body = await req.json().catch(() => ({}));
  const name = String(body.name ?? "").trim().slice(0, 60);
  const time = TIMES.includes(body.time) ? body.time : "Flexible";
  if (!name) return { error: "name_required" };
  return { name, time, dates: body.dates };
}

const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
const UPLOAD_RE = /^up-[a-z0-9-]+\.jpg$/;

// Name the decoder from the file's first bytes, so ImageMagick never guesses
// a format (SVG, MVG, ...) from untrusted input.
function sniff(b) {
  const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "webp";
  if (ascii(0, 4) === "GIF8") return "gif";
  if (ascii(4, 4) === "ftyp" && /^(avif|avis)$/.test(ascii(8, 4))) return "avif";
  if (ascii(4, 4) === "ftyp" && /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii(8, 4))) return "heic";
  return null;
}

// Re-encode as a resized JPEG: fixes rotation and strips metadata such as GPS location.
async function savePhoto(file) {
  if (file.size > MAX_PHOTO_BYTES) return { error: "too_big" };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const fmt = sniff(bytes);
  if (!fmt) return { error: "not_an_image" };
  const name = `up-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}.jpg`;
  const proc = Bun.spawn(["convert", `${fmt}:-[0]`, "-auto-orient", "-resize", "1600x1600>", "-strip", "-quality", "85", `jpeg:${UPLOAD_DIR}${name}`],
    { stdin: bytes, stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), 30000);
  const code = await proc.exited;
  clearTimeout(timer);
  if (code !== 0) { rmSync(UPLOAD_DIR + name, { force: true }); return { error: "unreadable" }; }
  return { file: name };
}

// Every response goes through finish(): gzip and ETag for the page and the JSON API.
Bun.serve({
  port: PORT,
  maxRequestBodySize: 10 * MAX_PHOTO_BYTES,
  async fetch(req, server) { return finish(req, await route(req, server)); },
});

async function route(req, server) {
  const url = new URL(req.url), { pathname } = url;

  // The page arrives with the current state inside, so photos and sign-ups show on first paint
  // instead of after a second round trip to /api/state.
  if (pathname === "/" || pathname === "/index.html") {
    const page = (await Bun.file(PAGE).text()).replace('<script id="app-js">', () =>
      `<script id="server-state" type="application/json">${JSON.stringify(state(seasonParam(url))).replace(/</g, "\\u003c")}</script>\n<script id="app-js">`);
    return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  if (ICONS[pathname])
    return serveFile(req, new URL("." + pathname, import.meta.url).pathname, "public, max-age=86400", ICONS[pathname]);

  if (pathname.startsWith("/photos/")) {
    const f = fileParam(pathname, "/photos/");
    if (!PHOTO_RE.test(f)) return new Response("Not found", { status: 404 });
    const w = Number(url.searchParams.get("w"));
    if (w) return (await variant(req, PHOTO_DIR, f, w, "public, max-age=86400")) || new Response("Not found", { status: 404 });
    return serveFile(req, PHOTO_DIR + f, "public, max-age=86400");
  }

  if (pathname.startsWith("/uploads/")) {
    const f = fileParam(pathname, "/uploads/");
    if (!UPLOAD_RE.test(f)) return new Response("Not found", { status: 404 });
    const w = Number(url.searchParams.get("w"));
    if (w) return (await variant(req, UPLOAD_DIR, f, w, "public, max-age=31536000, immutable")) || new Response("Not found", { status: 404 });
    // Upload names are random and never reused, so the bytes behind one never change.
    return serveFile(req, UPLOAD_DIR + f, "public, max-age=31536000, immutable", "image/jpeg");
  }

  if (pathname === "/api/state" && req.method === "GET") return json(state(seasonParam(url)));

  // Anyone can add photos of the kittens (up to 10 at a time) and remove uploaded ones.
  // A slot photo (one per slot) replaces the previous one.
  if (pathname === "/api/photos" && req.method === "POST") {
    const form = await req.formData().catch(() => null);
    const slot = form ? String(form.get("slot") ?? "") : "";
    if (!SLOTS.includes(slot)) return json({ error: "bad_slot" }, 400);
    const files = form ? form.getAll("photos").filter((f) => f instanceof Blob).slice(0, slot ? 1 : 10) : [];
    if (!files.length) return json({ error: "no_files" }, 400);
    const name = String(form.get("name") ?? "").trim().slice(0, 60);
    const insert = db.query("INSERT INTO photos (file, name, slot) VALUES (?, ?, ?)");
    let failed = 0;
    for (const f of files) {
      const r = await savePhoto(f);
      if (r.error) { failed++; continue; }
      if (slot) for (const old of db.query("SELECT id, file FROM photos WHERE slot = ? AND season = 0").all(slot)) {
        db.query("DELETE FROM photos WHERE id = ?").run(old.id); rmSync(UPLOAD_DIR + old.file, { force: true }); dropVariants(old.file);
        db.query("DELETE FROM comments WHERE photo = ?").run(old.file);
      }
      insert.run(r.file, name, slot);
    }
    return json({ ...state(), failed }, failed === files.length ? 400 : 200);
  }
  const ph = /^\/api\/photos\/(\d+)$/.exec(pathname);
  if (ph && req.method === "DELETE") {
    const row = db.query("SELECT file FROM photos WHERE id = ? AND season = 0").get(Number(ph[1]));
    if (row) {
      db.query("DELETE FROM photos WHERE id = ?").run(Number(ph[1])); rmSync(UPLOAD_DIR + row.file, { force: true }); dropVariants(row.file);
      db.query("DELETE FROM comments WHERE photo = ?").run(row.file);
    }
    return json(state());
  }

  // A sitter's question, answered only from the care instructions on this page.
  if (pathname === "/api/ask" && req.method === "POST") {
    if (!aiEnabled()) return json({ error: "ai_off" }, 503);
    const b = await req.json().catch(() => ({}));
    const question = String(b.question ?? "").trim().slice(0, 500);
    if (!question) return json({ error: "question_required" }, 400);
    // Earlier turns of this conversation, so "and how often?" makes sense.
    const history = (Array.isArray(b.history) ? b.history : []).slice(-3)
      .filter((t) => t && typeof t.q === "string" && typeof t.a === "string")
      .flatMap((t) => [{ role: "user", content: t.q.slice(0, 500) }, { role: "assistant", content: t.a.slice(0, 1500) }]);
    if (!aiAllowed(clientIP(req, server))) return json({ error: "ai_limit" }, 429);
    try {
      const answer = await ask({
        system: `You help pet sitters looking after three kittens while their owners are away. Answer ONLY from the care instructions below; they are everything the owners wrote down.
- Be brief and warm: one to four short sentences, or a few numbered steps when it's a how-to. Plain text, no markdown headings or bold.
- If the instructions don't cover it, say so plainly and suggest asking the owners. Never guess at amounts, products or medical advice.
- If a kitten seems hurt, sick, not eating, vomiting, or missing, say to contact the owners right away.
- Dates are YYYY-MM-DD in San Francisco time; "choresLastSignedOff" says when each recurring task was last done.

<care_instructions>
${await careBrief()}
</care_instructions>`,
        messages: [...history, { role: "user", content: question }],
        maxTokens: 1500,
      });
      return json({ answer });
    } catch (err) {
      return aiErrorResponse(err);
    }
  }

  // Looks at a kitten photo and drafts a short note to the owners; the sitter edits it and posts it as a comment.
  if (pathname === "/api/caption" && req.method === "POST") {
    if (!aiEnabled()) return json({ error: "ai_off" }, 503);
    const b = await req.json().catch(() => ({}));
    const photo = String(b.photo ?? ""), name = String(b.name ?? "").trim().slice(0, 60);
    if (!photoExists(photo)) return json({ error: "no_photo" }, 404);
    if (!aiAllowed(clientIP(req, server))) return json({ error: "ai_limit" }, 429);
    // A 720px JPEG is plenty for Claude to see what's going on, and far fewer tokens than the original.
    const small = await makeVariant(UPLOAD_RE.test(photo) ? UPLOAD_DIR : PHOTO_DIR, photo, 720, false);
    if (!small) return json({ error: "unreadable" }, 400);
    const page = await pageConfig();
    const kittens = (page.kittens || []).map((k) => {
      const first = k.split(" ")[0];
      return `- ${first}: ${page.bios?.[first.toLowerCase()]?.looks || ""}`;
    }).join("\n");
    try {
      const data = Buffer.from(await Bun.file(small).arrayBuffer()).toString("base64");
      const text = await ask({
        system: `A pet sitter is looking after ${page.owners || "the owners"}' kittens and wants to leave a comment on a photo for the owners to read while they're away. Write that comment${name ? `, as ${name}` : ""}.
- One or two short, warm, specific sentences about what you can actually see: who, what they're doing, their mood. No hashtags, at most one emoji, no sign-off.
- Name a kitten only when the photo clearly matches its description; otherwise say "the kittens" or "this one".
- If there are no kittens in the photo, just describe it briefly and kindly.
The kittens:
${kittens}`,
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data } },
          { type: "text", text: "Write the comment." },
        ] }],
        maxTokens: 600,
      });
      return json({ text: text.slice(0, 1000) });
    } catch (err) {
      return aiErrorResponse(err);
    }
  }

  // Comment on a photo, or reply to a comment on it; anyone can remove a comment (and its replies).
  if (pathname === "/api/comments" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const photo = String(b.photo ?? ""), parent = b.parent == null ? null : Number(b.parent);
    const name = String(b.name ?? "").trim().slice(0, 60), text = String(b.body ?? "").trim().slice(0, 1000);
    if (!name) return json({ error: "name_required" }, 400);
    if (!text) return json({ error: "body_required" }, 400);
    if (!photoExists(photo)) return json({ error: "no_photo", ...state() }, 404);
    if (parent !== null && !db.query("SELECT 1 FROM comments WHERE id = ? AND photo = ? AND season = 0").get(parent, photo))
      return json({ error: "gone", ...state() }, 404);
    db.query("INSERT INTO comments (photo, parent, name, body) VALUES (?, ?, ?, ?)").run(photo, parent, name, text);
    return json(state());
  }
  const cm = /^\/api\/comments\/(\d+)$/.exec(pathname);
  if (cm && req.method === "DELETE") {
    if (db.query("SELECT 1 FROM comments WHERE id = ? AND season = 0").get(Number(cm[1]))) deleteThread(Number(cm[1]));
    return json(state());
  }

  // Sign off a chore as done on a given day; anyone can remove a sign-off made by mistake.
  if (pathname === "/api/chores" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const task = String(body.task ?? ""), date = String(body.date ?? "");
    const name = String(body.name ?? "").trim().slice(0, 60);
    if (!name) return json({ error: "name_required" }, 400);
    if (!TASK_RE.test(task) || !isDay(date)) return json({ error: "bad_request" }, 400);
    // A sign-off dated in the future would make the chore look done until then for everyone.
    if (date > todaySF()) return json({ error: "future_date" }, 400);
    db.query("INSERT INTO chores (task, date, name) VALUES (?, ?, ?)").run(task, date, name);
    return json(state());
  }
  const ch = /^\/api\/chores\/(\d+)$/.exec(pathname);
  if (ch && req.method === "DELETE") {
    db.query("DELETE FROM chores WHERE id = ? AND season = 0").run(Number(ch[1]));
    return json(state());
  }

  // Reserve one or more days under one name and time of day.
  if (pathname === "/api/reservations" && req.method === "POST") {
    const r = await readReservation(req);
    if (r.error) return json({ error: r.error }, 400);
    const dates = Array.isArray(r.dates) ? [...new Set(r.dates)] : [];
    if (!dates.length || dates.length > 60 || !dates.every(isDay)) return json({ error: "bad_dates" }, 400);
    // Skip days this person already has (picking a covered day again, a resent request).
    const insert = db.query(`INSERT INTO reservations (date, name, time) SELECT ?1, ?2, ?3
      WHERE NOT EXISTS (SELECT 1 FROM reservations WHERE date = ?1 AND lower(name) = lower(?2) AND season = 0)`);
    db.transaction(() => { for (const d of dates) insert.run(d, r.name, r.time); })();
    return json(state());
  }

  const m = /^\/api\/reservations\/(\d+)$/.exec(pathname);
  if (m) {
    const id = Number(m[1]);
    if (req.method === "DELETE") {
      db.query("DELETE FROM reservations WHERE id = ? AND season = 0").run(id);
      return json(state());
    }
    if (req.method === "PUT") {
      const r = await readReservation(req);
      if (r.error) return json({ error: r.error }, 400);
      const res = db.query("UPDATE reservations SET name = ?, time = ?, updated_at = datetime('now') WHERE id = ? AND season = 0").run(r.name, r.time, id);
      if (!res.changes) return json({ error: "gone", ...state() }, 404);
      return json(state());
    }
  }

  return new Response("Not found", { status: 404 });
}

console.log(`kitten sign-up on http://localhost:${PORT}`);
