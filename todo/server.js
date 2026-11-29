import { Database } from "bun:sqlite";
import { STARTER_PROJECTS, parseLine, projectFor, REPEAT_RE, nextDue } from "./capture.js";
import { aiEnabled, ask, aiErrorResponse } from "../lib/claude.js";

const PORT = Number(process.env.TODO_PORT || 1242);
const PUBLIC_DIR = new URL("./public/", import.meta.url);
const DB_PATH = process.env.TODO_DB || new URL("../data/todo.db", import.meta.url).pathname;

const db = new Database(DB_PATH, { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color       TEXT NOT NULL DEFAULT '#6c5ad8',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS todos (
    id           INTEGER PRIMARY KEY,
    project_id   INTEGER REFERENCES projects(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    notes        TEXT NOT NULL DEFAULT '',
    label        TEXT CHECK (label IN ('urgent', 'north_star')),
    due_date     TEXT,
    done         INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS todos_project ON todos(project_id);
  CREATE TABLE IF NOT EXISTS sections (
    id          INTEGER PRIMARY KEY,
    project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    position    INTEGER NOT NULL DEFAULT 0,
    collapsed   INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
// Subsections arrived after todos; deleting one drops its tasks back to "no subsection".
if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = 'section_id'").get())
  db.exec("ALTER TABLE todos ADD COLUMN section_id INTEGER REFERENCES sections(id) ON DELETE SET NULL");
// Each North Star is also a sub-project: other tasks can live inside it (one level deep).
if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = 'parent_id'").get())
  db.exec("ALTER TABLE todos ADD COLUMN parent_id INTEGER REFERENCES todos(id) ON DELETE CASCADE");
// Projects nest: a project can live inside another, any depth deep.
if (!db.query("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'parent_id'").get())
  db.exec("ALTER TABLE projects ADD COLUMN parent_id INTEGER REFERENCES projects(id) ON DELETE SET NULL");
// Archived projects (and everything inside them) drop out of the lists but keep their tasks.
if (!db.query("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'archived_at'").get())
  db.exec("ALTER TABLE projects ADD COLUMN archived_at TEXT");
// Any project can have keywords: tasks and Day Log notes fall into the one they match most.
if (!db.query("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'keywords'").get())
  db.exec("ALTER TABLE projects ADD COLUMN keywords TEXT NOT NULL DEFAULT ''");
// Projects and "themes" were briefly separate lists; they're all just projects now.
if (db.query("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'is_theme'").get())
  db.exec("ALTER TABLE projects DROP COLUMN is_theme");
// Repeating tasks: `repeat` is a rule like "1 month"; completing one makes the next copy,
// remembered in `repeat_next_id` so un-completing it can take that copy back.
if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = 'repeat'").get())
  db.exec("ALTER TABLE todos ADD COLUMN repeat TEXT");
if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = 'repeat_next_id'").get())
  db.exec("ALTER TABLE todos ADD COLUMN repeat_next_id INTEGER");
// Pending: a task you're waiting on (a delivery, a reply). `waiting_since` is the day it went
// pending, `remind_on` the day it comes back to ask whether it's still pending.
// A monthly/yearly series' real day of the month (31 for "the 31st"), carried from copy to
// copy so a short month (Feb 28) doesn't pull every later one back to the 28th.
if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = 'repeat_day'").get())
  db.exec("ALTER TABLE todos ADD COLUMN repeat_day INTEGER");
for (const col of ["waiting_since", "remind_on"])
  if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = ?").get(col))
    db.exec(`ALTER TABLE todos ADD COLUMN ${col} TEXT`);
// Do after: a task that waits for another (`after_id`) stays out of your lists until that one
// is done. Deleting the first task frees the one waiting on it.
if (!db.query("SELECT 1 FROM pragma_table_info('todos') WHERE name = 'after_id'").get())
  db.exec("ALTER TABLE todos ADD COLUMN after_id INTEGER REFERENCES todos(id) ON DELETE SET NULL");
db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
/* Images attached to tasks, kept in the database with everything else. A deleted task's
   images are let go (todo_id NULL, orphaned_at set) rather than dropped, so Undo can take
   them back; after a day they're cleared out for good. */
db.exec(`
  CREATE TABLE IF NOT EXISTS images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    todo_id     INTEGER REFERENCES todos(id) ON DELETE SET NULL,
    name        TEXT NOT NULL DEFAULT '',
    type        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    data        BLOB NOT NULL,
    orphaned_at TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS images_todo ON images(todo_id);
`);
const clearOrphans = () =>
  db.exec("DELETE FROM images WHERE todo_id IS NULL AND (orphaned_at IS NULL OR orphaned_at < datetime('now', '-1 day'))");
clearOrphans();

/* Start with Work, Health, Social and Domestic, each with keywords. A top-level project
   already called one of those (or e.g. "home" for Domestic) takes them on instead, keeping
   everything inside it. Runs once, so deleted or renamed ones stay that way. */
if (!db.query("SELECT 1 FROM settings WHERE key = 'themes_seeded'").get()) {
  db.transaction(() => {
    for (const t of STARTER_PROJECTS) {
      const existing = db.query("SELECT * FROM projects WHERE parent_id IS NULL AND keywords = ''").all()
        .find((p) => t.aliases.includes(p.name.trim().toLowerCase()));
      if (existing)
        db.query("UPDATE projects SET name = ?, keywords = ?, description = CASE WHEN description = '' THEN ? ELSE description END WHERE id = ?")
          .run(t.name, t.keywords.join(", "), t.description, existing.id);
      else
        db.query("INSERT INTO projects (name, description, color, keywords) VALUES (?, ?, ?, ?)")
          .run(t.name, t.description, t.color, t.keywords.join(", "));
    }
    db.query("INSERT INTO settings (key, value) VALUES ('themes_seeded', ?)").run(new Date().toISOString());
  })();
}

const LABELS = new Set(["urgent", "north_star", null]);

class BadRequest extends Error {}

/* Validate a todo/project payload; `partial` allows omitting fields on PATCH. */
function cleanTodo(body, partial) {
  const out = {};
  if (!partial || "title" in body) {
    const title = String(body.title ?? "").trim();
    if (!title) throw new BadRequest("Title is required");
    out.title = title.slice(0, 500);
  }
  if ("notes" in body) out.notes = String(body.notes ?? "").slice(0, 10000);
  if ("label" in body) {
    const label = body.label || null;
    if (!LABELS.has(label)) throw new BadRequest("Label must be urgent, north_star or empty");
    out.label = label;
  }
  if ("due_date" in body) {
    const d = body.due_date || null;
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new BadRequest("Due date must be YYYY-MM-DD");
    out.due_date = d;
  }
  if ("project_id" in body) {
    const pid = body.project_id == null || body.project_id === "" ? null : Number(body.project_id);
    if (pid !== null && !db.query("SELECT 1 FROM projects WHERE id = ?").get(pid))
      throw new BadRequest("No such project");
    out.project_id = pid;
  }
  for (const k of ["waiting_since", "remind_on"])
    if (k in body) {
      const d = body[k] || null;
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new BadRequest(`${k} must be YYYY-MM-DD`);
      out[k] = d;
    }
  if ("repeat" in body) {
    const r = body.repeat ? String(body.repeat).trim().toLowerCase() : null;
    if (r && !REPEAT_RE.test(r)) throw new BadRequest('Repeat must look like "1 week" or "3 month"');
    out.repeat = r;
  }
  if ("after_id" in body)
    out.after_id = body.after_id == null || body.after_id === "" ? null : Number(body.after_id);
  if ("parent_id" in body)
    out.parent_id = body.parent_id == null || body.parent_id === "" ? null : Number(body.parent_id);
  if ("section_id" in body)
    out.section_id = body.section_id == null || body.section_id === "" ? null : Number(body.section_id);
  if ("done" in body) {
    out.done = body.done ? 1 : 0;
    out.completed_at = body.done ? new Date().toISOString() : null;
  }
  return out;
}

/* A task can wait for one other task, as long as that task exists and the chain never comes
   back round to it ("A after B after A" would hide both for good). */
function fitAfter(fields, id) {
  if (fields.after_id == null) return fields;
  if (!Number.isInteger(fields.after_id) || fields.after_id === id || !db.query("SELECT 1 FROM todos WHERE id = ?").get(fields.after_id))
    throw new BadRequest(fields.after_id === id ? "A task can't wait for itself" : "A task can only wait for another task that exists");
  if (id != null)
    for (let cur = fields.after_id, n = 0; cur != null && n < 1000; n++) {
      if (cur === id) throw new BadRequest("That would make the two tasks wait for each other");
      cur = db.query("SELECT after_id FROM todos WHERE id = ?").get(cur)?.after_id ?? null;
    }
  return fields;
}

/* A project's ancestors, nearest first. */
function ancestorsOf(id) {
  const out = [];
  for (let cur = db.query("SELECT parent_id FROM projects WHERE id = ?").get(id)?.parent_id; cur != null && !out.includes(cur);
       cur = db.query("SELECT parent_id FROM projects WHERE id = ?").get(cur)?.parent_id) out.push(cur);
  return out;
}

function cleanProject(body, partial, id = null) {
  const out = {};
  if (!partial || "name" in body) {
    const name = String(body.name ?? "").trim();
    if (!name) throw new BadRequest("Name is required");
    out.name = name.slice(0, 200);
  }
  if ("description" in body) out.description = String(body.description ?? "").slice(0, 5000);
  if ("color" in body) {
    if (!/^#[0-9a-f]{6}$/i.test(body.color || "")) throw new BadRequest("Color must be #rrggbb");
    out.color = body.color;
  }
  if ("parent_id" in body) {
    const pid = body.parent_id == null || body.parent_id === "" ? null : Number(body.parent_id);
    if (pid !== null) {
      if (!db.query("SELECT 1 FROM projects WHERE id = ?").get(pid)) throw new BadRequest("No such project");
      if (id != null && (pid === id || ancestorsOf(pid).includes(id)))
        throw new BadRequest("A project can't go inside itself or one of its own sub-projects");
    }
    out.parent_id = pid;
  }
  if ("archived" in body) out.archived_at = body.archived ? new Date().toISOString() : null;
  if ("keywords" in body) out.keywords = String(body.keywords ?? "").slice(0, 10000);
  return out;
}

/* Rules for tasks inside a North Star: the parent must be a top-level North Star, a
   child can't itself be a North Star, and a child always shares its parent's project
   and subsection. Moving a child elsewhere by project/subsection takes it out. */
function fitParent(fields, existing) {
  const label = "label" in fields ? fields.label : existing?.label ?? null;
  if (existing?.parent_id != null && !("parent_id" in fields) &&
      (("project_id" in fields && fields.project_id !== existing.project_id) ||
       ("section_id" in fields && fields.section_id !== existing.section_id))) fields.parent_id = null;
  const parentId = "parent_id" in fields ? fields.parent_id : existing?.parent_id ?? null;
  if (parentId != null) {
    const parent = db.query("SELECT * FROM todos WHERE id = ?").get(parentId);
    if (!parent || parent.label !== "north_star" || parent.parent_id != null || parent.id === existing?.id)
      throw new BadRequest("Tasks can only go inside a North Star");
    if (label === "north_star") throw new BadRequest("A North Star can't go inside another North Star");
    if ("parent_id" in fields) { fields.project_id = parent.project_id; fields.section_id = parent.section_id; }
  }
  if (existing?.label === "north_star" && "label" in fields && label !== "north_star") {
    const n = db.query("SELECT COUNT(*) n FROM todos WHERE parent_id = ?").get(existing.id).n;
    if (n) throw new BadRequest(`This North Star has ${n} task${n === 1 ? "" : "s"} inside — move them out first`);
  }
  return fields;
}

/* A task's subsection must belong to its project; moving projects clears it. */
function fitSection(fields, existing) {
  const projectId = "project_id" in fields ? fields.project_id : existing?.project_id ?? null;
  if ("project_id" in fields && !("section_id" in fields) && existing?.section_id != null &&
      fields.project_id !== existing.project_id) fields.section_id = null;
  if (fields.section_id != null) {
    const sec = db.query("SELECT project_id FROM sections WHERE id = ?").get(fields.section_id);
    if (!sec || sec.project_id !== projectId) throw new BadRequest("That subsection isn't in this task's project");
  }
  return fields;
}

function cleanSection(body, partial) {
  const out = {};
  if (!partial || "name" in body) {
    const name = String(body.name ?? "").trim();
    if (!name) throw new BadRequest("Name is required");
    out.name = name.slice(0, 200);
  }
  if (!partial) {
    const pid = Number(body.project_id);
    if (!db.query("SELECT 1 FROM projects WHERE id = ?").get(pid)) throw new BadRequest("No such project");
    out.project_id = pid;
    out.position = db.query("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM sections WHERE project_id = ?").get(pid).n;
  }
  if ("collapsed" in body) out.collapsed = body.collapsed ? 1 : 0;
  return out;
}

/* Swap a subsection with its neighbour; positions are renumbered so gaps never matter. */
function moveSection(id, dir) {
  const sec = db.query("SELECT * FROM sections WHERE id = ?").get(id);
  if (!sec) return null;
  const ids = db.query("SELECT id FROM sections WHERE project_id = ? ORDER BY position, id").all(sec.project_id).map((r) => r.id);
  const i = ids.indexOf(id), j = i + dir;
  if (j >= 0 && j < ids.length) [ids[i], ids[j]] = [ids[j], ids[i]];
  const set = db.query("UPDATE sections SET position = ? WHERE id = ?");
  db.transaction(() => ids.forEach((sid, n) => set.run(n, sid)))();
  return db.query("SELECT * FROM sections WHERE id = ?").get(id);
}

function insert(table, fields) {
  const keys = Object.keys(fields);
  const sql = `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")}) RETURNING *`;
  return db.query(sql).get(...keys.map((k) => fields[k]));
}

function update(table, id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(",")} WHERE id = ? RETURNING *`;
  return db.query(sql).get(...keys.map((k) => fields[k]), id);
}

// `archived` is 1 when the project or any project it sits inside is archived.
const listProjects = () =>
  db.query(`
    WITH RECURSIVE arch(id) AS (
      SELECT id FROM projects WHERE archived_at IS NOT NULL
      UNION SELECT p.id FROM projects p JOIN arch a ON p.parent_id = a.id
    )
    SELECT p.*, p.id IN (SELECT id FROM arch) AS archived,
      (SELECT COUNT(*) FROM todos t WHERE t.project_id = p.id AND t.done = 0) AS open_count,
      (SELECT COUNT(*) FROM todos t WHERE t.project_id = p.id) AS total_count
    FROM projects p ORDER BY p.created_at, p.id`).all();

const listSections = () => db.query("SELECT * FROM sections ORDER BY project_id, position, id").all();

/* A repeating task just completed: make its next copy (once). Un-completed: take that copy
   back, if it's still open. */
function repeatOnDone(before, row, today) {
  if (row.done && !before.done && row.repeat) {
    const live = row.repeat_next_id != null && db.query("SELECT 1 FROM todos WHERE id = ?").get(row.repeat_next_id);
    if (live) return row;
    const anchor = row.repeat_day ?? (row.due_date ? Number(row.due_date.slice(8)) : null);
    const next = insert("todos", {
      title: row.title, notes: row.notes, label: row.label, repeat: row.repeat, repeat_day: anchor,
      due_date: nextDue(row.due_date, row.repeat, today, anchor),
      project_id: row.project_id, section_id: row.section_id, parent_id: row.parent_id,
    });
    return update("todos", row.id, { repeat_next_id: next.id });
  }
  if (!row.done && before.done && row.repeat_next_id != null) {
    db.query("DELETE FROM todos WHERE id = ? AND done = 0").run(row.repeat_next_id);
    return update("todos", row.id, { repeat_next_id: null });
  }
  return row;
}
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

// Each task carries `images`: [{id, name, type, size}] (the bytes are at /api/images/:id).
const IMAGE_COLS = "id, todo_id, name, type, size, created_at";
const listTodos = () => {
  const byTodo = new Map();
  for (const img of db.query(`SELECT ${IMAGE_COLS} FROM images WHERE todo_id IS NOT NULL ORDER BY id`).all()) {
    if (!byTodo.has(img.todo_id)) byTodo.set(img.todo_id, []);
    byTodo.get(img.todo_id).push(img);
  }
  return db.query("SELECT * FROM todos ORDER BY done, created_at DESC, id DESC").all().map((t) => ({ ...t, images: byTodo.get(t.id) || [] }));
};
const withImages = (t) => t && { ...t, images: db.query(`SELECT ${IMAGE_COLS} FROM images WHERE todo_id = ? ORDER BY id`).all(t.id) };

// Formats every browser can show. No SVG: it can carry scripts.
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"]);
const MAX_IMAGE = 15 * 1024 * 1024;

async function addImage(todoId, req) {
  if (!db.query("SELECT 1 FROM todos WHERE id = ?").get(todoId)) return null;
  const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!IMAGE_TYPES.has(type)) throw new BadRequest("That kind of image can't be shown here — use JPEG, PNG, GIF or WebP");
  const data = new Uint8Array(await req.arrayBuffer());
  if (!data.length) throw new BadRequest("That image is empty");
  if (data.length > MAX_IMAGE) throw new BadRequest("Images can be up to 15 MB");
  let name = "";
  try { name = decodeURIComponent(req.headers.get("x-name") || ""); } catch {}
  return db.query(`INSERT INTO images (todo_id, name, type, size, data) VALUES (?, ?, ?, ?, ?) RETURNING ${IMAGE_COLS}`)
    .get(todoId, name.slice(0, 200), type, data.length, data);
}

// Let go of images (a deleted task's, or one removed by hand) so Undo can take them back.
const orphanImages = (where, ...args) =>
  db.query(`UPDATE images SET todo_id = NULL, orphaned_at = datetime('now') WHERE ${where}`).run(...args);
// Undo: give let-go images back to a task.
function adoptImages(todoId, ids) {
  if (!Array.isArray(ids)) return;
  const q = db.query("UPDATE images SET todo_id = ?, orphaned_at = NULL WHERE id = ? AND todo_id IS NULL");
  for (const i of ids.slice(0, 200)) q.run(todoId, Number(i));
}

// The projects writing can be sorted into: active ones with keywords.
const listKeyworded = () => listProjects().filter((p) => !p.archived && p.keywords.trim());

/* Free-form capture: each line of `text` becomes a task, filed into the project its
   #tag names (created if missing), else the project its words match the keywords of, else
   `default_project_id` (Day Log passes a note's project), else the Inbox. On a project page
   the page passes `project_id`, and lines without a #tag go there instead. `choices`, lined
   up with the parsed lines, overrides that per line: `{project_id}` (null = Inbox) and/or
   `{section_id}` and/or `{label}` ("urgent", "north_star" or null). A line with no due date of its own gets `default_due` (the page's today).
   With `dry`, nothing is written — the parse comes back so the page can
   preview it. */
const THEN_RE = /^\s*(?:[-*•]\s*)?(?:(?:and\s+)?then|after that|afterwards|→|->)[\s,:]+/i;
function capture(body) {
  // Relative dates ("tomorrow", "friday") count from the page's today, not the server's UTC
  // clock: `today` if given, else `default_due` (the page and Day Log pass their today there).
  const anchor = [body.today, body.default_due].find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ""));
  const [y, m, d] = (anchor || localToday()).split("-").map(Number);
  // A line starting "then …" (or "after that", "→") waits for the task on the line before it.
  const items = [];
  for (const line of String(body.text ?? "").split(/\r?\n/)) {
    const after = THEN_RE.test(line);
    const it = parseLine(after ? line.replace(THEN_RE, "") : line, new Date(y, m - 1, d));
    if (it) items.push({ ...it, after_prev: after && items.length > 0 });
  }
  if (items.length > 100) throw new BadRequest("That's more than 100 lines — split it up");
  const notes = String(body.notes ?? "").slice(0, 10000);
  // Never file into an archived project; an active one of the same name (or a new one) instead.
  const projects = listProjects().filter((p) => !p.archived).map(({ id, name }) => ({ id, name }));
  const find = (names) => {
    for (const n of names) {
      const p = projects.find((x) => x.name.trim().toLowerCase() === n.toLowerCase());
      if (p) return p;
    }
    return null;
  };
  const keyworded = listKeyworded();
  const fallback = body.default_project_id != null ? projects.find((p) => p.id === Number(body.default_project_id)) ?? null : null;
  // `project_id` (the project page you're on) takes every line without a #tag, ahead of keywords.
  const here = body.project_id != null ? projects.find((p) => p.id === Number(body.project_id)) ?? null : null;
  const resolve = (it) => {
    if (it.project) return find([it.project]) || { id: null, name: it.project };
    return here || projectFor(it.title, keyworded) || fallback;
  };
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const defaultDue = /^\d{4}-\d{2}-\d{2}$/.test(body.default_due || "") ? body.default_due : null;
  const sectionIn = (sid, pid) => {
    if (sid == null || sid === "" || pid == null) return null;
    const sec = db.query("SELECT id, project_id FROM sections WHERE id = ?").get(Number(sid));
    if (!sec || sec.project_id !== pid) throw new BadRequest("That subsection isn't in the chosen project");
    return sec.id;
  };
  let prevId = null;
  return db.transaction(() => items.map((it0, i) => {
    const choice = choices[i] && typeof choices[i] === "object" ? choices[i] : {};
    if ("label" in choice && !LABELS.has(choice.label ?? null)) throw new BadRequest("Label must be urgent, north_star or empty");
    const it = { ...it0, due_date: it0.due_date ?? defaultDue, label: "label" in choice ? choice.label ?? null : it0.label };
    let p;
    if ("project_id" in choice) {
      p = choice.project_id == null || choice.project_id === "" ? null : projects.find((x) => x.id === Number(choice.project_id));
      if (p === undefined) throw new BadRequest("That project doesn't exist or is archived");
    } else p = resolve(it);
    const section_id = sectionIn(choice.section_id, p?.id ?? null);
    const out = { ...it, project_id: p?.id ?? null, project_name: p?.name ?? null, new_project: !!p && p.id == null, section_id };
    if (body.dry) return out;
    if (p && p.id == null) {
      p = insert("projects", { name: p.name });
      projects.push(p);
    }
    out.todo = insert("todos", { title: it.title, label: it.label, due_date: it.due_date, repeat: it.repeat, project_id: p?.id ?? null, section_id, notes,
      after_id: it.after_prev ? prevId : null });
    out.project_id = p?.id ?? null;
    prevId = out.todo.id;
    return out;
  }))();
}

/* ---------- Claude ----------
   Only ever on a click: ✨ Read with Claude (free-form notes the rules can't make sense of) and
   ✨ Break down (a vague task into steps). Both come back for you to check before anything is
   added; nothing here writes to the database. Hidden while there's no ANTHROPIC_API_KEY. */
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const realISO = (s) => {
  if (!ISO_RE.test(s || "")) return null;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? s : null;
};
const weekdayOf = (iso) => new Date(iso + "T12:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
// The active projects, one per line with their path and a few keywords, for Claude to file into.
function projectsBrief() {
  const all = listProjects().filter((p) => !p.archived);
  const byId = new Map(all.map((p) => [p.id, p]));
  const path = (p) => { const out = []; for (let c = p; c && !out.includes(c.name); c = byId.get(c.parent_id)) out.unshift(c.name); return out.join(" › "); };
  return { all, text: all.map((p) => `${p.id}: ${path(p)}` + (p.keywords.trim() ? ` (e.g. ${p.keywords.split(",").slice(0, 12).map((w) => w.trim()).filter(Boolean).join(", ")})` : "")).join("\n") };
}

const CAPTURE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["tasks"],
  properties: { tasks: { type: "array", items: {
    type: "object", additionalProperties: false,
    required: ["title", "due_date", "repeat_every", "repeat_unit", "project_id", "urgent"],
    properties: {
      title: { type: "string", description: "Short task title in the user's words, without the date, repeat or urgency words" },
      due_date: { type: "string", description: "YYYY-MM-DD, or empty when no date is given or implied" },
      repeat_every: { type: "integer", description: "0 when it doesn't repeat" },
      repeat_unit: { type: "string", enum: ["", "day", "week", "month", "year"] },
      project_id: { type: "integer", description: "id from the project list, or 0 when none clearly fits" },
      urgent: { type: "boolean" },
    } } } },
};

async function aiCapture(body) {
  const text = String(body.text ?? "").trim().slice(0, 8000);
  if (!text) throw new BadRequest("Write something first");
  const today = realISO(body.today) || localToday();
  const { all, text: list } = projectsBrief();
  const here = body.project_id != null ? all.find((p) => p.id === Number(body.project_id)) : null;
  const out = await ask({
    system: "You turn someone's loosely written notes into to-do tasks for their personal to-do list. " +
      "Make one task per distinct thing to do; skip anything that isn't something to do. Keep titles short and in their words. " +
      "Only set a due date or a repeat when the notes say or clearly imply one; work dates out from today. " +
      "Pick a project only when one clearly fits, else 0. Mark urgent only when they say so (urgent, asap, !).",
    prompt: `Today is ${weekdayOf(today)}, ${today}.\n\nProjects:\n${list || "(none)"}\n` +
      (here ? `\nThey're on the ${here.name} page, so tasks with no clearer home go there (id ${here.id}).\n` : "") +
      `\nNotes:\n<notes>\n${text}\n</notes>`,
    schema: CAPTURE_SCHEMA,
  });
  const byId = new Map(all.map((p) => [p.id, p]));
  return (out.tasks || []).slice(0, 100).map((t) => {
    const title = String(t.title || "").trim().slice(0, 500);
    const repeat = t.repeat_every > 0 && t.repeat_unit ? `${Math.min(t.repeat_every, 999)} ${t.repeat_unit}` : null;
    const p = byId.get(t.project_id) ?? here ?? null;  // like the rules: a project page takes the rest
    return title && {
      title, label: t.urgent ? "urgent" : null, due_date: realISO(t.due_date), repeat: repeat && REPEAT_RE.test(repeat) ? repeat : null,
      project: null, project_id: p?.id ?? null, project_name: p?.name ?? null, new_project: false, section_id: null,
    };
  }).filter(Boolean);
}

const BREAKDOWN_SCHEMA = {
  type: "object", additionalProperties: false, required: ["steps"],
  properties: { steps: { type: "array", items: { type: "string" } } },
};

async function aiBreakdown(id) {
  const t = db.query("SELECT * FROM todos WHERE id = ?").get(id);
  if (!t) return null;
  const p = t.project_id != null ? db.query("SELECT name, description FROM projects WHERE id = ?").get(t.project_id) : null;
  const kids = db.query("SELECT title FROM todos WHERE parent_id = ? ORDER BY id").all(id).map((k) => k.title);
  const out = await ask({
    system: "You break a vague or big to-do into the concrete next steps that get it done, for someone's personal to-do list. " +
      "Give 3 to 7 steps in the order they'd be done, each a short action starting with a verb, specific enough to just do. " +
      "No numbering, no commentary, no steps they've already listed.",
    prompt: `Task: ${t.title}` + (t.notes.trim() ? `\nNotes: ${t.notes.slice(0, 2000)}` : "") +
      (p ? `\nProject: ${p.name}${p.description ? ` — ${p.description.slice(0, 300)}` : ""}` : "") +
      (kids.length ? `\nSteps already listed:\n${kids.map((k) => "- " + k).join("\n")}` : ""),
    schema: BREAKDOWN_SCHEMA,
  });
  return (out.steps || []).map((s) => String(s).trim().replace(/^[-*•\d.)\s]+/, "").slice(0, 500)).filter(Boolean).slice(0, 10);
}

async function aiApi(req, action, body) {
  if (!action && req.method === "GET") return json({ enabled: aiEnabled() });
  if (req.method !== "POST") return notFound();
  if (!aiEnabled()) return json({ error: "AI is off: add ANTHROPIC_API_KEY to /workspace/.env" }, 503);
  try {
    if (action === "capture") return json({ items: await aiCapture(body) });
    if (action === "breakdown") {
      const steps = await aiBreakdown(Number(body.id));
      return steps ? json({ steps }) : notFound();
    }
  } catch (err) {
    if (err instanceof BadRequest) throw err;
    return aiErrorResponse(err);
  }
  return notFound();
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const notFound = () => json({ error: "Not found" }, 404);

async function api(req, url) {
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
  const [resource, rawId] = parts;
  const id = rawId === undefined ? null : Number(rawId);
  // Images: raw bytes in, raw bytes out.
  if (resource === "todos" && parts[2] === "images" && req.method === "POST") {
    const img = await addImage(id, req);
    return img ? json(img, 201) : notFound();
  }
  if (resource === "images" && id !== null && req.method === "GET") {
    const img = db.query("SELECT type, data FROM images WHERE id = ?").get(id);
    if (!img) return notFound();
    return new Response(img.data, { headers: {
      "content-type": img.type, "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" } });
  }
  const body = ["POST", "PATCH"].includes(req.method) ? await req.json().catch(() => ({})) : null;
  if (resource === "images" && id !== null) {
    // Remove (let go, for Undo) or put back: PATCH {todo_id}.
    if (req.method === "DELETE") return orphanImages("id = ?", id).changes ? json({ ok: true }) : notFound();
    if (req.method === "PATCH") {
      adoptImages(Number(body.todo_id), [id]);
      return json(db.query(`SELECT ${IMAGE_COLS} FROM images WHERE id = ?`).get(id) ?? null);
    }
  }

  if (resource === "ai") return aiApi(req, rawId, body ?? {});

  if (resource === "state" && req.method === "GET") return json({ projects: listProjects(), sections: listSections(), todos: listTodos() });

  // Which project a piece of writing falls into, by keywords (Day Log asks this for each note).
  if (resource === "classify" && req.method === "POST") {
    const p = projectFor(String(body.text ?? "").slice(0, 200000), listKeyworded());
    return json({ project: p ? { id: p.id, name: p.name, color: p.color } : null });
  }
  if (resource === "capture" && req.method === "POST") return json({ items: capture(body) }, body.dry ? 200 : 201);

  if (resource === "projects") {
    if (id === null) {
      if (req.method === "GET") return json(listProjects());
      if (req.method === "POST") return json(insert("projects", cleanProject(body, false)), 201);
    } else {
      if (req.method === "GET") return json(db.query("SELECT * FROM projects WHERE id = ?").get(id) ?? null) ;
      if (req.method === "PATCH") return json(update("projects", id, cleanProject(body, true, id)) ?? null);
      if (req.method === "DELETE") {
        // Sub-projects survive their parent: they move up a level.
        const r = db.transaction(() => {
          db.query("UPDATE projects SET parent_id = (SELECT parent_id FROM projects WHERE id = ?) WHERE parent_id = ?").run(id, id);
          return db.query("DELETE FROM projects WHERE id = ?").run(id);
        })();
        return r.changes ? json({ ok: true }) : notFound();
      }
    }
  }

  if (resource === "sections") {
    if (id === null) {
      if (req.method === "GET") return json(listSections());
      if (req.method === "POST") return json(insert("sections", cleanSection(body, false)), 201);
    } else {
      if (req.method === "PATCH") {
        if (body.move === -1 || body.move === 1) return json(moveSection(id, body.move));
        return json(update("sections", id, cleanSection(body, true)) ?? null);
      }
      if (req.method === "DELETE") {
        const r = db.query("DELETE FROM sections WHERE id = ?").run(id);
        return r.changes ? json({ ok: true }) : notFound();
      }
    }
  }

  if (resource === "todos") {
    if (id === null) {
      if (req.method === "GET") return json(listTodos());
      if (req.method === "POST") {
        const fields = fitAfter(fitSection(fitParent(cleanTodo(body, false), null), null), null);
        // Undo of a delete brings a finished task back as it was: when it was completed, and
        // the repeat copy it already made (so it isn't made twice).
        if (fields.done) {
          if (typeof body.completed_at === "string" && !isNaN(Date.parse(body.completed_at))) fields.completed_at = body.completed_at;
          if (body.repeat_next_id != null && db.query("SELECT 1 FROM todos WHERE id = ?").get(Number(body.repeat_next_id)))
            fields.repeat_next_id = Number(body.repeat_next_id);
        }
        const row = insert("todos", fields);
        adoptImages(row.id, body.image_ids);  // Undo of a delete brings its images back
        return json(withImages(row), 201);
      }
    } else {
      if (req.method === "GET") return json(withImages(db.query("SELECT * FROM todos WHERE id = ?").get(id)) ?? null);
      if (req.method === "PATCH") {
        const existing = db.query("SELECT * FROM todos WHERE id = ?").get(id);
        if (!existing) return notFound();
        const fields = fitAfter(fitSection(fitParent(cleanTodo(body, true), existing), existing), id);
        // A new due date or rule starts the series over from that date's own day.
        if (("due_date" in fields && fields.due_date !== existing.due_date) || ("repeat" in fields && fields.repeat !== existing.repeat))
          fields.repeat_day = null;
        const updated = db.transaction(() => {
          const row = update("todos", id, fields);
          // Children travel with their North Star.
          if (row.project_id !== existing.project_id || row.section_id !== existing.section_id)
            db.query("UPDATE todos SET project_id = ?, section_id = ? WHERE parent_id = ?").run(row.project_id, row.section_id, id);
          // The page sends its own `today`: the server's clock is UTC, not yours.
          return repeatOnDone(existing, row, /^\d{4}-\d{2}-\d{2}$/.test(body.today || "") ? body.today : localToday());
        })();
        // A repeat copy just made comes back with it, so the page needn't reload everything.
        const out = withImages(updated);
        if (updated.repeat_next_id != null && updated.repeat_next_id !== existing.repeat_next_id)
          out.repeat_next = withImages(db.query("SELECT * FROM todos WHERE id = ?").get(updated.repeat_next_id));
        return json(out);
      }
      if (req.method === "DELETE") {
        const r = db.transaction(() => {
          orphanImages("todo_id IN (SELECT id FROM todos WHERE id = ? OR parent_id = ?)", id, id);
          return db.query("DELETE FROM todos WHERE id = ?").run(id);
        })();
        clearOrphans();
        return r.changes ? json({ ok: true }) : notFound();
      }
    }
  }
  return notFound();
}

/* ---------- compression ---------- */
const TEXT_FILE = /\.(html|js|css|svg|json)$/;
const acceptsGzip = (req) => /\bgzip\b/.test(req.headers.get("accept-encoding") || "");
const gzCache = new Map();  // path → { etag, body }: each file is gzipped once per edit
async function gzipFile(path, file, etag) {
  const hit = gzCache.get(path);
  if (hit?.etag === etag) return hit.body;
  const body = Bun.gzipSync(new Uint8Array(await file.arrayBuffer()), { level: 9 });
  gzCache.set(path, { etag, body });
  return body;
}

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        const res = await api(req, url);
        if (res.headers.get("content-type") !== "application/json") return res;
        const text = await res.text();
        // A GET/PATCH on a missing row returns null from the helpers above.
        if (res.status === 200 && text === "null") return notFound();
        const headers = new Headers(res.headers);
        // GETs revalidate: unchanged data is a 304 with no body (the page and Day Log poll /api/state).
        if (req.method === "GET" && res.status === 200) {
          const etag = `W/"${Bun.hash(text).toString(36)}"`;
          headers.set("etag", etag);
          headers.set("cache-control", "no-cache");
          if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
        }
        if (text.length > 1024 && acceptsGzip(req)) {
          headers.set("content-encoding", "gzip");
          headers.set("vary", "accept-encoding");
          return new Response(Bun.gzipSync(text), { status: res.status, headers });
        }
        return new Response(text, { status: res.status, headers });
      } catch (err) {
        if (err instanceof BadRequest) return json({ error: err.message }, 400);
        console.error(err);
        return json({ error: "Server error" }, 500);
      }
    }

    const path = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    if (path.includes("..")) return new Response("Not found", { status: 404 });
    const file = Bun.file(new URL(path, PUBLIC_DIR));
    if (!(await file.exists())) return new Response("Not found", { status: 404 });
    // Revalidated on every load, but a 304 when unchanged; text goes out gzipped.
    const etag = `W/"${file.size.toString(36)}-${file.lastModified.toString(36)}"`;
    const headers = { "cache-control": "no-cache", etag, vary: "accept-encoding" };
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    if (TEXT_FILE.test(path) && acceptsGzip(req))
      return new Response(await gzipFile(path, file, etag), { headers: { ...headers, "content-type": file.type, "content-encoding": "gzip" } });
    return new Response(file, { headers });
  },
});

console.log(`todo listening on http://localhost:${server.port}`);
