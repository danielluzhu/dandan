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

const json = (body) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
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
  return new Response(html, {
    headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-cache" },
  });
}

const notFound = () => new Response("Not found", { status: 404 });

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/api/hosting") {
      try {
        return json({ stats: hostingStats(), recent: recentEvents() });
      } catch {
        // The events DB may be mid-write or absent; the page degrades without it.
        return json({ stats: null, recent: [] });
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
    // Feed photos have a smaller .webp twin (scripts/make-webp.sh); send it when the
    // browser says it can take it. ~28% fewer bytes, same pixels at display size.
    if (path.endsWith(".jpg")) {
      vary = "Accept";
      if ((req.headers.get("accept") || "").includes("image/webp")) {
        const webp = Bun.file(PUBLIC_PATH + path.slice(0, -4) + ".webp");
        // Skip a stale twin if the JPEG was replaced and the script not re-run.
        if ((await webp.exists()) && webp.lastModified >= file.lastModified) file = webp;
      }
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
      return new Response(file, { headers });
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
