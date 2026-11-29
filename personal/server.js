import { readdirSync, renameSync, rmSync, watch } from "node:fs";
import { Database } from "bun:sqlite";

const PORT = Number(process.env.PERSONAL_PORT || 3002);
const PUBLIC_PATH = new URL("./public/", import.meta.url).pathname;
const EVENTS_DB = new URL("../data/events.db", import.meta.url).pathname;

/* The events site owns this database; we only ever read from it. Open it lazily so a
   missing or locked file hides the hosting section instead of crashing the whole site. */
let _db = null;
function eventsDb() {
  if (!_db) _db = new Database(EVENTS_DB, { readonly: true });
  return _db;
}

/* Every feed JPEG (public/img/feed) gets a .webp twin, so a photo you add or replace needs no step
   of your own: twins are made at startup, whenever a photo changes (watched), and on the
   first request for a photo whose twin is missing or older than it. Written to a temp file
   and renamed, so a half-written twin is never served. */
const IMG_PATH = PUBLIC_PATH + "img/feed/";
const converting = new Set();
async function makeWebp(jpg) {
  if (converting.has(jpg)) return;
  converting.add(jpg);
  const webp = jpg.slice(0, -4) + ".webp", tmp = webp + ".tmp";
  try {
    const src = Bun.file(jpg), out = Bun.file(webp);
    if (!(await src.exists())) return;
    if ((await out.exists()) && out.lastModified >= src.lastModified) return;
    const proc = Bun.spawn(["convert", jpg, "-strip", "-quality", "80", "-define", "webp:method=6", "webp:" + tmp], { stderr: "pipe" });
    if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
    renameSync(tmp, webp);
    console.log(`webp: ${webp.slice(PUBLIC_PATH.length)} (${src.size} → ${Bun.file(webp).size} bytes)`);
  } catch (err) {
    rmSync(tmp, { force: true });
    console.error(`webp: couldn't convert ${jpg.slice(PUBLIC_PATH.length)}: ${String(err.message || err).trim()}`);
  } finally {
    converting.delete(jpg);
  }
}
function allJpegs(dir = IMG_PATH) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? allJpegs(dir + e.name + "/") : e.name.endsWith(".jpg") ?[dir + e.name] : []);
}
for (const jpg of allJpegs()) makeWebp(jpg);
try {
  const pending = new Map();  // debounce: a copy in progress fires many events
  watch(IMG_PATH, { recursive: true }, (_event, name) => {
    if (!name?.endsWith(".jpg")) return;
    clearTimeout(pending.get(name));
    pending.set(name, setTimeout(() => { pending.delete(name); makeWebp(IMG_PATH + name); }, 1500));
  });
} catch (err) {
  console.error(`webp: not watching for new photos (${err.message}); they still convert on first request`);
}

const CATEGORY_LABEL = {
  mahjong: "Mahjong", hikes: "Hikes", film: "Film Night", cabin: "Cabin Trips",
  parties: "Parties", homeless: "Road Trips", dining: "Dining", tasting: "Drink Tasting",
};

function hostingStats() {
  const db = eventsDb();
  const totals = db
    .query("SELECT COUNT(*) events, COALESCE(SUM(going_count),0) rsvps FROM events WHERE hidden = 0")
    .get();
  const byCat = db
    .query(`SELECT category, COUNT(*) n FROM events WHERE hidden = 0 GROUP BY category ORDER BY n DESC`)
    .all()
    .map((r) => ({ ...r, label: CATEGORY_LABEL[r.category] || r.category }));
  return { ...totals, byCat };
}

function recentEvents(limit = 8) {
  return eventsDb()
    .query(
      `SELECT title, category, start_date, image_url, image_thumb, going_count, location
       FROM events
       WHERE hidden = 0 AND image_url IS NOT NULL AND start_date IS NOT NULL
       ORDER BY start_date DESC LIMIT ?`
    )
    .all(limit)
    .map((e) => ({ ...e, label: CATEGORY_LABEL[e.category] || e.category }));
}

const json = (req, body) =>
  maybeGzip(req, JSON.stringify(body), {
    "content-type": "application/json",
    "cache-control": "public, max-age=300",
  });

/* Link-preview scrapers (Instagram, iMessage, Slack) ignore a relative og:image, so the
   share card had no photo. Make it absolute for whichever host the page was asked on. */
function originOf(req) {
  const raw = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "").split(",")[0].trim();
  const host = /^[\w.\-:\[\]]+$/.test(raw) ? raw : `localhost:${PORT}`;
  const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(host);
  const fwd = req.headers.get("x-forwarded-proto");
  const proto = fwd === "http" || fwd === "https" ? fwd : local ? "http" : "https";
  return `${proto}://${host}`;
}

async function serveIndex(req) {
  const file = Bun.file(PUBLIC_PATH + "index.html");
  const html = (await file.text()).replace(/(<meta property="og:(?:image|url)" content=")\//g, `$1${originOf(req)}/`);
  const headers = { "content-type": "text/html;charset=utf-8", "cache-control": "no-cache" };
  return maybeGzip(req, html, headers); // per-host, so not cached; ~0.1 ms
}

/* gzip text responses (HTML, CSS, JS, JSON). Static files are compressed once per
   mtime and kept in memory; the whole public folder is a few KB of text. */
const gzCache = new Map();
const wantsGzip = (req) => /\bgzip\b/.test(req.headers.get("accept-encoding") || "");
const isText = (type) => /^(text\/|application\/(json|javascript))/.test(type || "");

function maybeGzip(req, body, headers, cacheKey) {
  if (!isText(headers["content-type"])) return new Response(body, { headers });
  headers.vary = headers.vary ? `${headers.vary}, Accept-Encoding` : "Accept-Encoding";
  if (!wantsGzip(req)) return new Response(body, { headers });
  let gz = cacheKey && gzCache.get(cacheKey);
  if (!gz) {
    gz = Bun.gzipSync(typeof body === "string" ? body : new Uint8Array(body));
    if (cacheKey) gzCache.set(cacheKey, gz);
  }
  return new Response(gz, { headers: { ...headers, "content-encoding": "gzip" } });
}

const notFound = () => new Response("Not found", { status: 404 });

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/api/hosting") {
      try {
        return json(req, { stats: hostingStats(), recent: recentEvents() });
      } catch {
        // The events DB may be mid-write or absent; the page degrades without it.
        return json(req, { stats: null, recent: [] });
      }
    }

    let path;
    try {
      path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    } catch {
      return notFound();
    }
    // Check the decoded path: "%2e%2e%2f" used to slip past this and blow up Bun.file.
    if (path.includes("..") || path.includes("\\") || path.includes("\0")) return notFound();

    if (path === "index.html") return serveIndex(req);

    let file = Bun.file(PUBLIC_PATH + path);
    let vary = null;
    // Photos have a smaller .webp twin, made automatically (see makeWebp); send it when the
    // browser says it can take it. ~28% fewer bytes, same pixels at display size.
    if (path.endsWith(".jpg")) {
      vary = "Accept";
      const webp = Bun.file(PUBLIC_PATH + path.slice(0, -4) + ".webp");
      const fresh = (await webp.exists()) && webp.lastModified >= file.lastModified;
      // A new or replaced photo gets its twin on its first request; the JPEG goes out meanwhile.
      if (!fresh && (await file.exists())) makeWebp(PUBLIC_PATH + path);
      else if (fresh && (req.headers.get("accept") || "").includes("image/webp")) file = webp;
    }
    if (await file.exists()) {
      // Photos get replaced under the same filenames, so revalidate rather than
      // pinning a stale copy in the browser for a day.
      const lastModified = new Date(file.lastModified).toUTCString();
      const headers = { "cache-control": "no-cache", "last-modified": lastModified, "content-type": file.type };
      if (vary) headers.vary = vary;
      if (req.headers.get("if-modified-since") === lastModified) {
        return new Response(null, { status: 304, headers });
      }
      if (!isText(file.type)) return new Response(file, { headers });
      return maybeGzip(req, await file.arrayBuffer(), headers, `${path}:${file.lastModified}`);
    }
    return notFound();
  },
  // Never show Bun's dev error page (source + stack) to the public.
  development: false,
  error() {
    return new Response("Something went wrong", { status: 500 });
  },
});

console.log(`personal → http://localhost:${server.port}`);
