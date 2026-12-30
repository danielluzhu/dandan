// Ends the current kitten-sitting season and starts the next one.
//   bun kitten/archive-season.js 2026-12-30 2027-01-12
// The current trip (from the page config) and everything signed up, logged, uploaded or commented
// during it are filed as a past season: still on the page at ?season=N, but read-only. Then the
// page's trip is set to the new dates, so the calendar starts empty. Run it with the server up or down.
import { Database } from "bun:sqlite";

const PAGE = new URL("./index.html", import.meta.url).pathname;
const DB_PATH = new URL("../data/kitten.db", import.meta.url).pathname;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const [start, end] = process.argv.slice(2);
if (!DAY.test(start || "") || !DAY.test(end || "") || end < start) {
  console.error("usage: bun kitten/archive-season.js NEW-START NEW-END   (YYYY-MM-DD, end on or after start)");
  process.exit(1);
}

const page = await Bun.file(PAGE).text();
const re = /("trip":)\{"start":"([^"]*)","end":"([^"]*)"\}/;
const m = re.exec(page);
if (!m) { console.error("no \"trip\" found in the page config"); process.exit(1); }
const [, , oldStart, oldEnd] = m;
if (oldStart === start && oldEnd === end) { console.error("that's already the current season"); process.exit(1); }

const db = new Database(DB_PATH);
// The server adds these on start; make sure they exist even if it hasn't run since the change.
db.run(`CREATE TABLE IF NOT EXISTS seasons (id INTEGER PRIMARY KEY AUTOINCREMENT, start TEXT NOT NULL, end TEXT NOT NULL,
  archived_at TEXT NOT NULL DEFAULT (datetime('now')))`);
for (const t of ["reservations", "chores", "photos", "comments"])
  if (!db.query(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'season'`).get())
    db.run(`ALTER TABLE ${t} ADD COLUMN season INTEGER NOT NULL DEFAULT 0`);

const moved = {};
const id = db.transaction(() => {
  const id = Number(db.query("INSERT INTO seasons (start, end) VALUES (?, ?)").run(oldStart, oldEnd).lastInsertRowid);
  moved.reservations = db.query("UPDATE reservations SET season = ? WHERE season = 0").run(id).changes;
  moved.chores = db.query("UPDATE chores SET season = ? WHERE season = 0").run(id).changes;
  // Slot photos (where the vacuum is) carry on into the new season.
  moved.photos = db.query("UPDATE photos SET season = ? WHERE season = 0 AND slot = ''").run(id).changes;
  moved.comments = db.query("UPDATE comments SET season = ? WHERE season = 0 AND photo NOT IN (SELECT file FROM photos WHERE slot != '')").run(id).changes;
  return id;
})();

await Bun.write(PAGE, page.replace(re, (_, k) => `${k}{"start":"${start}","end":"${end}"}`));
console.log(`Archived ${oldStart} – ${oldEnd} as season ${id} (?season=${id}):`, moved);
console.log(`New season: ${start} – ${end}`);
