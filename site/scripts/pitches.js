/* Read inbound pitches from the contact form.
 *
 *   bun run site/scripts/pitches.js            # newest 20
 *   bun run site/scripts/pitches.js --all
 *   bun run site/scripts/pitches.js --fit      # best Claude fit score first
 *   bun run site/scripts/pitches.js --triage   # have Claude triage any not yet triaged
 *   bun run site/scripts/pitches.js --csv > pitches.csv
 */
import { Database } from "bun:sqlite";
import { aiEnabled, migrate, triagePitch } from "../triage.js";

const DB = new URL("../../data/pitches.db", import.meta.url).pathname;
const args = new Set(process.argv.slice(2));
const db = new Database(DB);
if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pitches'").get()) {
  console.log("No pitches yet.");
  process.exit(0);
}
migrate(db);

if (args.has("--triage")) {
  if (!aiEnabled()) {
    console.error("AI is off: add ANTHROPIC_API_KEY to /workspace/.env to triage pitches.");
    process.exit(1);
  }
  const todo = db.query("SELECT id FROM pitches WHERE triage IS NULL ORDER BY id").all();
  console.log(`Triaging ${todo.length} pitch${todo.length === 1 ? "" : "es"}…`);
  for (const { id } of todo) {
    try {
      await triagePitch(db, id);
      console.log(`  #${id} done`);
    } catch (err) {
      console.error(`  #${id} failed: ${err.message}`);
    }
  }
}

const order = args.has("--fit")
  ? "ORDER BY json_extract(triage, '$.fit') IS NULL, json_extract(triage, '$.fit') DESC, id DESC"
  : "ORDER BY id DESC";
const rows = db.query(`SELECT * FROM pitches ${order} ${args.has("--all") ? "" : "LIMIT 20"}`).all();

if (!rows.length) {
  console.log("No pitches yet.");
  process.exit(0);
}

if (args.has("--csv")) {
  const cols = Object.keys(rows[0]);
  const esc = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  console.log(cols.join(","));
  for (const r of rows) console.log(cols.map((c) => esc(r[c])).join(","));
  process.exit(0);
}

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const fitColor = (n) => (n >= 4 ? "\x1b[32m" : n === 3 ? "\x1b[33m" : "\x1b[31m");

function triageLines(raw) {
  let t;
  try {
    t = JSON.parse(raw);
  } catch {
    return [];
  }
  const lines = [`  ${fitColor(t.fit)}fit ${t.fit}/5 · ${t.verdict}\x1b[0m  ${t.summary}`];
  lines.push(dim(`  Claude: ${[t.stage, t.sector].filter(Boolean).join(" · ")} — ${t.fit_reason}`));
  if (t.red_flags?.length) lines.push(`  \x1b[31mflags:\x1b[0m ${t.red_flags.join("; ")}`);
  return lines;
}

let untriaged = 0;
for (const r of rows) {
  const meta = [r.company, r.sector, r.stage].filter(Boolean).join(" · ");
  console.log(`\n\x1b[1m#${r.id}  ${r.name}\x1b[0m  <${r.email}>   ${dim(r.created_at)}`);
  if (r.triage) for (const l of triageLines(r.triage)) console.log(l);
  else untriaged++;
  if (meta) console.log(`  ${meta}`);
  if (r.link) console.log(`  ${r.link}`);
  console.log(`  ${r.note.replaceAll("\n", "\n  ")}`);
}
console.log(`\n${rows.length} shown.`);
if (untriaged && aiEnabled()) console.log(dim(`${untriaged} not triaged yet — bun run pitches -- --triage`));
