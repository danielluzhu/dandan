"use strict";

const LABELS = [
  { v: null, text: "Unlabeled", icon: "" },
  { v: "urgent", text: "Urgent", icon: "⚡" },
  { v: "north_star", text: "North Star", icon: "★" },
];
const COLORS = ["#6c5ad8", "#3b82f6", "#0ea5a4", "#16a34a", "#ca8a04", "#ea580c", "#dc2626", "#db2777", "#64748b"];

const state = {
  projects: [],
  sections: [],         // project subsections
  todos: [],
  view: "all",          // all | plan | waiting | inbox | urgent | north_star | p<id> | n<id>
  openId: null,         // todo whose editor is expanded
  showDone: false,
  query: "",
  newLabel: null,
  addingSection: false, // the "+ Add subsection" input is showing
  renamingSection: null,
  confirmSection: null, // subsection whose delete is awaiting confirmation
  quickAdd: null,       // "s<id>" (subsection) or "n<id>" (North Star) with an inline add-task box open
  nsCollapsed: new Set(readCollapsed()),  // North Stars whose tasks are folded away
  pCollapsed: new Set(readCollapsed("todo.pCollapsed")),  // projects whose sub-projects are folded in the sidebar
  showArchived: readCollapsed("todo.showArchived") === true,  // the sidebar's Archived list is open
  inboxAll: readCollapsed("todo.inboxAll") === true,  // the Inbox shows every task, not just unsorted ones
  planUndated: readCollapsed("todo.planUndated") === true,  // Plan today also goes through tasks with no date
  waitDays: Number(readCollapsed("todo.waitDays")) || 3,  // how long a task stays pending before it asks again
  planSeen: new Set(),  // tasks dealt with (or skipped) in Plan today since the page loaded
  ai: false,            // Claude helpers are on (the server has an API key)
  breakdown: null,      // ✨ Break down in a task's editor: { id, loading } or { id, steps: [{ title, on }], into }
};

function readCollapsed(key = "todo.nsCollapsed") {
  try { return JSON.parse(localStorage.getItem(key) || "[]"); } catch { return []; }
}
function saveCollapsed() {
  try {
    localStorage.setItem("todo.nsCollapsed", JSON.stringify([...state.nsCollapsed]));
    localStorage.setItem("todo.pCollapsed", JSON.stringify([...state.pCollapsed]));
    localStorage.setItem("todo.showArchived", JSON.stringify(state.showArchived));
    localStorage.setItem("todo.inboxAll", JSON.stringify(state.inboxAll));
    localStorage.setItem("todo.planUndated", JSON.stringify(state.planUndated));
    localStorage.setItem("todo.waitDays", JSON.stringify(state.waitDays));
  } catch {}
}

/* ---------- helpers ---------- */
const $ = (sel) => document.querySelector(sel);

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

async function api(method, path, body) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, action) {
  const t = $("#toast");
  t.replaceChildren(h("span", {}, msg));
  if (action) t.append(h("button", { onclick: () => { t.hidden = true; action.run(); } }, action.label));
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 6000 : 2800);
}

const fail = (err) => toast(err.message || "Something went wrong");

const projectById = (id) => state.projects.find((p) => p.id === id);
const sectionById = (id) => state.sections.find((s) => s.id === id);
const sectionsOf = (projectId) => state.sections.filter((s) => s.project_id === projectId);
const currentProject = () => (/^p\d/.test(state.view) ? projectById(Number(state.view.slice(1))) : null);
const subProjectsOf = (id) => state.projects.filter((p) => (p.parent_id ?? null) === id);
// Every active project in sidebar order — each one followed by its sub-projects — with its
// depth. A project whose parent is missing is treated as top-level. `archived` is 1 for an
// archived project and everything inside one (the server works that out); they're left out.
function projectTree(skip = null) {
  const out = [];
  const walk = (p, depth) => {
    if (p.id === skip || p.archived) return;
    out.push({ p, depth });
    subProjectsOf(p.id).forEach((c) => walk(c, depth + 1));
  };
  state.projects.filter((p) => p.parent_id == null || !projectById(p.parent_id)).forEach((p) => walk(p, 0));
  return out;
}
const ancestorsOf = (p) => {
  const out = [];
  for (let a = projectById(p.parent_id); a && !out.includes(a); a = projectById(a.parent_id)) out.unshift(a);
  return out;
};
const projectOptions = (skip) => projectTree(skip).map(({ p, depth }) => h("option", { value: p.id }, "\u2003".repeat(depth) + p.name));
// Tasks in archived projects stay out of every list but their project's own page.
const isLive = (t) => t.project_id == null || !projectById(t.project_id)?.archived;
// The archived projects to list in the sidebar: each one not already inside another archived one.
const archivedRoots = () => state.projects.filter((p) => p.archived_at && !projectById(p.parent_id)?.archived);
const todoById = (id) => state.todos.find((t) => t.id === id);
// A project's open tasks, as its page shows them: pending ones out until their check-in day,
// and ones waiting for another task out until that's done.
const openCount = (pid) => state.todos.filter((t) => t.project_id === pid && !t.done && !isAway(t)).length;
const childrenOf = (id) => state.todos.filter((t) => t.parent_id === id);
const isStar = (t) => t && t.label === "north_star" && t.parent_id == null;
// The North Star whose own page is showing (view "n<id>").
const currentStar = () => {
  if (!state.view.startsWith("n") || state.view === "north_star") return null;
  const t = todoById(Number(state.view.slice(1)));
  return isStar(t) ? t : null;
};
const VIEW_RE = /^(all|plan|waiting|inbox|urgent|north_star|p\d+|n\d+)$/;

const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const todayISO = () => isoOf(new Date());
const addDays = (iso, n) => { const d = new Date(iso + "T12:00"); d.setDate(d.getDate() + n); return isoOf(d); };

/* Push a task's due date back by n days — from its due date, or from today if it's overdue or
   has none, so a push always lands in the future. */
const PUSHES = [1, 3, 7];
function pushDue(t, n) {
  const today = todayISO();
  const due = addDays(t.due_date && t.due_date > today ? t.due_date : today, n);
  patchTodo(t.id, { due_date: due });
  toast(`Pushed to ${new Date(due + "T12:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}`);
}
/* Repeating tasks: a rule like "1 month". Completing one makes the next, due a step later. */
const REPEATS = ["1 day", "1 week", "2 week", "1 month", "3 month", "6 month", "1 year"];
const REPEAT_RE = /^([1-9]\d{0,2}) (day|week|month|year)s?$/;
function repeatText(rule) {
  const m = rule?.match(REPEAT_RE);
  if (!m) return "";
  if (m[1] === "1") return { day: "Daily", week: "Weekly", month: "Monthly", year: "Yearly" }[m[2]];
  return `Every ${m[1]} ${m[2]}s`;
}
// A repeat picker: the common rules, "Custom…" to type one, and the task's own if it's unusual.
function repeatSelect(current, onpick, attrs = {}) {
  const sel = h("select", { "aria-label": "Repeat", title: "Repeat", ...attrs,
    onchange: (e) => {
      let v = e.target.value;
      if (v === "custom") {
        const typed = (prompt("Repeat every… (e.g. 10 days, 4 weeks, 2 months)", "2 weeks") || "").trim().toLowerCase();
        const m = typed.match(/^(?:every\s+)?(\d{1,3})\s*(day|week|month|year)s?$/);
        if (!m || m[1] === "0") { if (typed) toast("Try something like “10 days” or “2 months”"); e.target.value = current || ""; return; }
        v = `${Number(m[1])} ${m[2]}`;
      }
      onpick(v || null);
    } },
    h("option", { value: "" }, "Doesn't repeat"),
    REPEATS.map((r) => h("option", { value: r }, "🔁 " + repeatText(r))),
    current && !REPEATS.includes(current) && h("option", { value: current }, "🔁 " + repeatText(current)),
    h("option", { value: "custom" }, "Custom…"));
  sel.value = current || "";
  return sel;
}
const fmtDay = (iso) => new Date(iso + "T12:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

/* Pending: a task you're waiting on — a delivery, a reply. It steps out of your lists until
   its check-back day, then comes back (and into Plan today) asking whether it's still pending. */
const WAITS = [[1, "1 day"], [3, "3 days"], [7, "1 week"], [14, "2 weeks"]];
const isWaiting = (t) => !!t && !t.done && !!t.waiting_since;
const isSnoozed = (t) => isWaiting(t) && !!t.remind_on && t.remind_on > todayISO();  // pending, not back yet
const isNudge = (t) => isWaiting(t) && !isSnoozed(t);                                 // pending, and back to ask
/* Do after: a task waiting for another one (`after_id`) is out of your lists until that one is
   done, then comes back on its own. */
const blockerOf = (t) => (t && !t.done && t.after_id != null ? todoById(t.after_id) : null);
const isBlocked = (t) => !!blockerOf(t) && !blockerOf(t).done;
const isAway = (t) => isSnoozed(t) || isBlocked(t);
const waitersOf = (t) => state.todos.filter((x) => x.after_id === t.id && !x.done);
const shortTitle = (t) => (t.title.length > 40 ? t.title.slice(0, 40) + "…" : t.title);
const sinceText = (iso) => iso === todayISO() ? "today" : iso === addDays(todayISO(), -1) ? "yesterday" : new Date(iso + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
function startWaiting(t, days = state.waitDays) {
  const back = addDays(todayISO(), days);
  const before = { waiting_since: t.waiting_since || null, remind_on: t.remind_on || null };
  patchTodo(t.id, { waiting_since: t.waiting_since || todayISO(), remind_on: back });
  toast(isWaiting(t) ? `Still pending — back ${fmtDay(back)}` : `⏳ Pending — it'll check in ${fmtDay(back)}`,
    { label: "Undo", run: () => patchTodo(t.id, before) });
}
function stopWaiting(t) {
  const before = { waiting_since: t.waiting_since, remind_on: t.remind_on };
  patchTodo(t.id, { waiting_since: null, remind_on: null });
  toast("No longer pending", { label: "Undo", run: () => patchTodo(t.id, before) });
}

// When a task was made: "today", "yesterday", or "Nov 12".
function madeText(t) {
  const made = isoOf(new Date(t.created_at.replace(" ", "T") + "Z"));
  const today = todayISO();
  if (made === today) return "today";
  if (made === addDays(today, -1)) return "yesterday";
  const d = new Date(made + "T12:00");
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}

function dueInfo(due) {
  if (!due) return null;
  const today = todayISO();
  const days = Math.round((new Date(due + "T00:00") - new Date(today + "T00:00")) / 86400000);
  let text;
  if (days === 0) text = "Today";
  else if (days === 1) text = "Tomorrow";
  else if (days === -1) text = "Yesterday";
  else {
    const d = new Date(due + "T00:00");
    text = d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  }
  return { text, cls: days < 0 ? "overdue" : days === 0 ? "today" : "" };
}

function byOpenOrder(a, b) {
  if (a.due_date && b.due_date && a.due_date !== b.due_date) return a.due_date < b.due_date ? -1 : 1;
  if (!!a.due_date !== !!b.due_date) return a.due_date ? -1 : 1;
  return b.id - a.id;
}

/* ---------- data ---------- */
async function load() {
  const data = await api("GET", "state");
  state.projects = data.projects;
  state.sections = data.sections;
  state.todos = data.todos;
  if (/^p\d/.test(state.view) && !currentProject()) state.view = "all";
  if (/^n\d/.test(state.view) && !currentStar()) state.view = "all";
  render();
}

function viewTodos() {
  const v = state.view;
  const q = state.query.trim().toLowerCase();
  const star = currentStar();
  let list = /^p\d/.test(v) ? state.todos : state.todos.filter(isLive);
  // Tasks inside a North Star render nested under it — except in the flat Urgent view, a
  // North Star's own page, and while filtering.
  // Pending tasks are out of the way until they're back to ask; the Pending page has them all.
  if (v === "waiting") return list.filter(isWaiting).filter((t) => !q || (t.title + " " + t.notes).toLowerCase().includes(q));
  // Waiting for another task: out until it's done (a search still finds them).
  list = list.filter((t) => !isSnoozed(t) && (!isBlocked(t) || (q && !/^p\d/.test(v))));
  if (star) list = list.filter((t) => t.parent_id === star.id);
  else if (v !== "urgent" && !q) list = list.filter((t) => t.parent_id == null);
  if (star) {}
  else if (v === "inbox" && !state.inboxAll) list = list.filter((t) => t.project_id == null);
  else if (v === "urgent" || v === "north_star") list = list.filter((t) => t.label === v);
  else if (/^p\d/.test(v)) list = list.filter((t) => t.project_id === Number(v.slice(1)));
  if (q) list = list.filter((t) => (t.title + " " + t.notes).toLowerCase().includes(q));
  return list;
}

/* ---------- rendering ---------- */
function render() {
  renderSidebar();
  renderHeader();
  renderComposer();
  renderList();
  location.hash = state.view === "all" ? "" : state.view;
}

function navItem(view, icon, name, count) {
  return h("button", {
    class: "nav-item" + (state.view === view ? " active" : ""),
    onclick: () => { if (!dragJustEnded()) go(view); },
  }, icon, h("span", { class: "name" }, name), h("span", { class: "count" }, count || ""));
}

function starNavs(projectId) {
  return state.todos
    .filter((t) => isStar(t) && !t.done && t.project_id === projectId)
    .sort((a, b) => a.id - b.id)
    .map((t) => {
      const el = navItem("n" + t.id, h("span", { class: "nav-icon", style: "color:var(--star)" }, "★"), t.title,
        childrenOf(t.id).filter((c) => !c.done).length);
      el.classList.add("nav-sub");
      el.dataset.drop = "into";
      el.dataset.parent = t.id;
      return el;
    });
}

function renderSidebar() {
  const open = state.todos.filter((t) => !t.done && isLive(t) && !isAway(t));
  const pending = state.todos.filter((t) => isWaiting(t) && isLive(t));
  const nudges = pending.filter(isNudge).length;
  const waitNav = navItem("waiting", h("span", { class: "nav-icon" }, "⏳"), "Pending", nudges ? `${nudges} to check` : pending.length);
  waitNav.classList.toggle("nudging", nudges > 0);
  const starNav = navItem("north_star", h("span", { class: "nav-icon", style: "color:var(--star)" }, "★"), "North Star", open.filter((t) => t.label === "north_star").length);
  const urgentNav = navItem("urgent", h("span", { class: "nav-icon", style: "color:var(--urgent)" }, "⚡"), "Urgent", open.filter((t) => t.label === "urgent").length);
  starNav.dataset.drop = "north_star";
  urgentNav.dataset.drop = "urgent";
  $("#views").replaceChildren(
    navItem("all", h("span", { class: "nav-icon" }, "☰"), "All tasks", open.length),
    navItem("plan", h("span", { class: "nav-icon" }, "🗓"), "Plan today", planQueue(false).length),
    waitNav,
    navItem("inbox", h("span", { class: "nav-icon" }, "📥"), "Inbox", open.filter((t) => t.project_id == null).length),
    ...starNavs(null),
    starNav,
    urgentNav,
  );
  const hidden = new Set();  // projects inside a folded parent
  renderProjectsNav(projectTree().flatMap(({ p, depth }) => projectNav(p, depth, hidden)));
}

/* One project in the sidebar, then its North Stars — or nothing while its parent is folded. */
function projectNav(p, depth, hidden) {
  if (p.parent_id != null && (hidden.has(p.parent_id) || state.pCollapsed.has(p.parent_id))) { hidden.add(p.id); return []; }
  const subs = subProjectsOf(p.id).filter((c) => !c.archived).length;
  const fold = subs
    ? h("span", { class: "p-fold" + (state.pCollapsed.has(p.id) ? " folded" : ""), title: state.pCollapsed.has(p.id) ? "Show sub-projects" : "Hide sub-projects",
        onclick: (e) => { e.stopPropagation(); toggleProjectFold(p.id); } }, "▾")
    : h("span", { class: "p-fold none" });
  const el = navItem("p" + p.id, h("span", { class: "nav-icon p-icon" }, fold, h("span", { class: "dot", style: `background:${p.color}` })), p.name, openCount(p.id));
  el.style.paddingLeft = 10 + depth * 16 + "px";
  el.classList.add("nav-project");
  el.dataset.drop = "project";
  el.dataset.project = p.id;
  el.addEventListener("pointerdown", (e) => pressProject(e, p, el));
  el.append(h("span", { class: "grip p-grip", "aria-hidden": "true" }, "⠿"));
  return [el, ...starNavs(p.id).map((s) => { s.style.paddingLeft = 30 + depth * 16 + "px"; return s; })];
}

function renderProjectsNav(projects) {
  const archived = archivedRoots();
  if (archived.length) {
    projects.push(h("button", {
      class: "archived-toggle" + (state.showArchived ? "" : " collapsed"),
      onclick: () => { state.showArchived = !state.showArchived; saveCollapsed(); renderSidebar(); },
    }, h("span", { class: "chev" }, "▾"), "Archived", h("span", { class: "count" }, archived.length)));
    if (state.showArchived || archived.some((p) => state.view === "p" + p.id))
      for (const p of archived) {
        const el = navItem("p" + p.id, h("span", { class: "nav-icon" }, h("span", { class: "dot", style: `background:${p.color}` })), p.name, "");
        el.classList.add("nav-archived");
        projects.push(el);
      }
  }
  $("#projects").replaceChildren(...(projects.length ? projects : [h("div", { class: "side-empty" }, "No projects yet — add one with +")]));
}

function toggleProjectFold(id) {
  if (state.pCollapsed.has(id)) state.pCollapsed.delete(id); else state.pCollapsed.add(id);
  saveCollapsed();
  renderSidebar();
}

function progressEl(kids) {
  const done = kids.filter((k) => k.done).length;
  const pct = kids.length ? Math.round((done / kids.length) * 100) : 0;
  return h("span", { class: "progress", title: `${done} of ${kids.length} done` },
    h("span", { class: "bar" }, h("span", { style: `width:${pct}%` })), `${done}/${kids.length}`);
}

function renderStarHeader(t) {
  const p = t.project_id != null ? projectById(t.project_id) : null;
  const sec = t.section_id != null ? sectionById(t.section_id) : null;
  $("#view-title").replaceChildren(h("span", { class: "star-glyph" }, "★"), t.title);
  const crumb = h("span", { class: "crumb" }, "North Star in ",
    h("a", { href: "#" + (p ? "p" + p.id : "inbox") }, p ? p.name : "Inbox"), sec && ` › ${sec.name}`);
  const kids = childrenOf(t.id);
  $("#view-desc").replaceChildren(crumb, kids.length ? h("span", {}, " · ", progressEl(kids)) : "", t.notes ? h("span", { class: "star-notes" }, t.notes) : "");
  $("#head-actions").replaceChildren(
    h("button", { class: "btn small", onclick: () => { state.openId = t.id; state.focusEditor = true; renderList(); } }, "Edit"),
    h("button", { class: "btn small", onclick: () => toggleDone(t) }, t.done ? "Reopen" : "Complete"));
  document.title = `★ ${t.title} · Todo`;
}

function renderHeader() {
  const star = currentStar();
  if (star) return renderStarHeader(star);
  const p = currentProject();
  const titles = { all: "All tasks", plan: "Plan today", waiting: "Pending", inbox: "Inbox", urgent: "Urgent", north_star: "North Star" };
  const title = $("#view-title");
  if (p) title.replaceChildren(h("span", { class: "dot", style: `background:${p.color}` }), p.name);
  else title.replaceChildren(titles[state.view]);
  const descs = {
    inbox: state.inboxAll ? "Every task, whatever project it's in." : "Tasks that don't belong to a project yet.",
    urgent: "Everything marked urgent, across every project.",
    waiting: "Tasks you're waiting on — a delivery, a reply. Each steps out of your lists, then comes back on its check-in day to ask if it's still pending.",
    plan: "Go through what's overdue — and pending tasks back to check in — one at a time: do it today, push it, finish it, or let it go.",
    north_star: "The tasks that matter most — the ones that move the needle.",
  };
  const up = p ? ancestorsOf(p) : [];
  const archivedBy = p?.archived && (p.archived_at ? p : [...up].reverse().find((a) => a.archived_at));
  $("#view-desc").replaceChildren(
    archivedBy ? h("span", { class: "archived-note" }, "🗄 ", archivedBy === p
      ? `Archived ${new Date(p.archived_at).toLocaleDateString(undefined, { dateStyle: "medium" })} — hidden from your lists, tasks kept.`
      : `Archived along with ${archivedBy.name}.`) : "",
    up.length ? h("span", { class: "crumb p-crumb" }, "Inside ", up.map((a, i) => [i ? " › " : "", h("a", { href: "#p" + a.id }, a.name)])) : "",
    p?.keywords?.trim() ? h("span", { class: "keywords-note" }, "New tasks and Day Log notes with words like ",
      h("i", {}, (p.keywords || "").split(",").slice(0, 6).map((w) => w.trim()).filter(Boolean).join(", ") || "(none yet)"),
      " land here. ", h("button", { class: "link-btn", onclick: () => openProjectDialog(p) }, "Edit keywords")) : "",
    p ? p.description : descs[state.view] || "");
  $("#head-actions").replaceChildren(
    ...(p?.archived ? [
      p.archived_at && h("button", { class: "btn small primary", onclick: () => setArchived(p, false) }, "Unarchive"),
      h("button", { class: "btn small", onclick: () => openProjectDialog(p) }, "Edit project"),
    ].filter(Boolean) : p ? [
      h("button", { class: "btn small", onclick: () => openProjectDialog(null, p.id) }, "+ Sub-project"),
      h("button", { class: "btn small", onclick: startAddSection }, "+ Subsection"),
      h("button", { class: "btn small", onclick: () => openProjectDialog(p) }, "Edit project"),
      h("button", { class: "btn small", title: "Hide this project and its tasks from your lists", onclick: () => setArchived(p, true) }, "Archive"),
    ] : state.view === "waiting" ? [
      h("span", { class: "seg-label" }, "New pending tasks check in after"),
      h("div", { class: "seg", role: "radiogroup", "aria-label": "Check in after" },
        WAITS.map(([n, text]) => h("button", {
          role: "radio", "aria-checked": String(state.waitDays === n),
          onclick: () => { state.waitDays = n; saveCollapsed(); render(); } }, text))),
    ] : state.view === "plan" ? [
      h("div", { class: "seg", role: "radiogroup", "aria-label": "Plan goes through" },
        [[false, "Overdue"], [true, `+ No date (${state.todos.filter((t) => !t.done && isLive(t) && !t.due_date).length})`]].map(([v, text]) => h("button", {
          role: "radio", "aria-checked": String(state.planUndated === v),
          onclick: () => { state.planUndated = v; saveCollapsed(); render(); } }, text))),
    ] : state.view === "inbox" ? [
      h("div", { class: "seg", role: "radiogroup", "aria-label": "Inbox shows" },
        [[false, "Unsorted"], [true, "All tasks"]].map(([v, text]) => h("button", {
          role: "radio", "aria-checked": String(state.inboxAll === v),
          onclick: () => { state.inboxAll = v; saveCollapsed(); render(); } }, text))),
    ] : []),
  );
  document.title = `${p ? p.name : titles[state.view]} · Todo`;
}

function renderComposer() {
  // Label picker: prefilled from Urgent / North Star views.
  if (state.view === "urgent" || state.view === "north_star") state.newLabel = state.view;
  const star = currentStar();
  // Inside a North Star, tasks can be Urgent or unlabeled but not North Stars themselves.
  if (star && state.newLabel === "north_star") state.newLabel = null;
  $("#new-label").replaceChildren(...LABELS.filter((l) => !star || l.v !== "north_star").map((l) =>
    h("button", {
      type: "button", role: "radio", "data-v": l.v ?? "",
      "aria-checked": String(state.newLabel === l.v),
      onclick: () => { state.newLabel = l.v; renderComposer(); },
    }, l.icon && h("span", {}, l.icon), l.text)));

  const sel = $("#new-project-select");
  const p = currentProject();
  const prev = sel.value;
  sel.replaceChildren(
    h("option", { value: "" }, "No project (Inbox)"),
    ...projectOptions(),
  );
  sel.value = p ? String(p.id) : state.view === "inbox" ? "" : prev && projectById(Number(prev)) ? prev : "";
  sel.hidden = !!p || !!star;

  const secSel = $("#new-section-select");
  const secs = p ? sectionsOf(p.id) : [];
  const prevSec = secSel.value;
  secSel.replaceChildren(h("option", { value: "" }, "No subsection"), ...secs.map((s) => h("option", { value: s.id }, s.name)));
  secSel.value = secs.some((s) => String(s.id) === prevSec) ? prevSec : "";
  secSel.hidden = !secs.length;
  $("#new-title").placeholder = star ? `Add a task to ★ ${star.title}…  (press N)` : "Add a task…  (press N)";
}

function section(key, title, todos, opts = {}) {
  const collapsed = opts.collapsible && !state.showDone;
  const head = h("div", { class: `section-head ${key}` + (collapsed ? " collapsed" : "") },
    opts.collapsible
      ? h("button", { onclick: () => { state.showDone = !state.showDone; renderList(); } },
          h("span", { class: "chev" }, "▾"), title, h("span", { class: "n" }, todos.length))
      : [title, h("span", { class: "n" }, todos.length)]);
  const body = collapsed ? [] : todos.length ? todos.map(itemEl) : [h("div", { class: "section-hint" }, opts.hint || "Nothing here.")];
  return h("div", { class: "section", "data-drop": opts.drop }, head, ...body);
}

function renderList() {
  const list = $("#list");
  document.body.classList.toggle("planning", state.view === "plan");
  if (state.view === "plan") return renderPlan(list);
  if (state.view === "waiting") return renderWaiting(list);
  const todos = viewTodos();
  const open = todos.filter((t) => !t.done).sort(byOpenOrder);
  const done = todos.filter((t) => t.done).sort((a, b) => (b.completed_at || "").localeCompare(a.completed_at || ""));

  const star = currentStar();
  if (star) return renderStarList(list, star, open, done);
  const subs = subProjectsEl();

  if (!todos.length) {
    const p = currentProject();
    const below = subTasksEl();
    list.replaceChildren(below ? h("div", { class: "section-hint" }, "No tasks directly in this project — add one above.") : h("div", { class: "empty" },
      h("div", { class: "big" }, state.query ? "🔍" : "✨"),
      state.query ? "No tasks match that filter."
        : p ? "This project has no tasks yet. Add the first one above."
        : "Nothing to do. Add a task above, or create a project in the sidebar."));
    if (!state.query && p && !sectionsOf(p.id).length) list.append(addSectionEl());
    if (!state.query && p && sectionsOf(p.id).length) { list.replaceChildren(...sectionsOf(p.id).map((s) => blockEl(s, [])), addSectionEl()); }
    if (subs) list.prepend(subs);
    if (below) list.append(below);
    list.querySelector("[data-autofocus]")?.focus();
    return;
  }

  const parts = [];
  const p = currentProject();
  const secs = p ? sectionsOf(p.id) : [];
  if (secs.length) {
    const loose = open.filter((t) => t.section_id == null);
    if (loose.length) parts.push(blockEl(null, loose));
    for (const s of secs) {
      const mine = open.filter((t) => t.section_id === s.id);
      if (!state.query || mine.length) parts.push(blockEl(s, mine));
    }
  } else if (state.view === "urgent" || state.view === "north_star") {
    parts.push(section("", "To do", open, { hint: "All clear." }));
  } else {
    const star = open.filter((t) => t.label === "north_star");
    const urgent = open.filter((t) => t.label === "urgent");
    const rest = open.filter((t) => !t.label);
    parts.push(section("north_star", "★ North Star", star, { drop: "north_star", hint: "No north star yet — drag a task here, or label one above." }));
    parts.push(section("urgent", "⚡ Urgent", urgent, { drop: "urgent", hint: "Nothing urgent. Nice." }));
    parts.push(section("", "Unlabeled", rest, { drop: "none", hint: "Nothing else on the list." }));
  }
  if (p) parts.push(addSectionEl());
  const pendingHere = p && !state.query ? state.todos.filter((t) => isSnoozed(t) && t.project_id === p.id && t.parent_id == null) : [];
  if (pendingHere.length) parts.push(section("pending", "⏳ Pending", pendingHere.sort((a, b) => a.remind_on.localeCompare(b.remind_on))));
  const afterHere = p && !state.query ? state.todos.filter((t) => isBlocked(t) && !isSnoozed(t) && t.project_id === p.id && t.parent_id == null) : [];
  if (afterHere.length) parts.push(section("after", "🔗 Up next — waiting for another task", afterHere.sort((a, b) => a.id - b.id)));
  const below = subTasksEl();
  if (below) parts.push(below);
  if (done.length) parts.push(section("", "Completed", done, { collapsible: true }));
  list.replaceChildren(...(subs ? [subs] : []), ...parts);
  list.querySelector("[data-autofocus]")?.focus();

  const focusEl = list.querySelector(".todo.open .e-title");
  if (focusEl && state.focusEditor) { focusEl.focus(); state.focusEditor = false; }
}

/* A project's sub-projects, as cards above its tasks. Each is a drop target for tasks. */
function subProjectsEl() {
  const p = currentProject();
  const subs = p && !state.query ? subProjectsOf(p.id).filter((c) => p.archived || !c.archived) : [];
  if (!subs.length) return null;
  const openIn = (id) => {  // open tasks in a project and everything inside it
    let n = openCount(id);
    for (const c of subProjectsOf(id)) n += openIn(c.id);
    return n;
  };
  return h("div", { class: "subprojects" }, subs.map((c) => {
    const n = openIn(c.id), inner = subProjectsOf(c.id).length;
    return h("a", { class: "subproject", href: "#p" + c.id, "data-drop": "project", "data-project": c.id },
      h("span", { class: "dot", style: `background:${c.color}` }),
      h("span", { class: "sp-name" }, c.name),
      h("span", { class: "sp-meta" }, `${n} open` + (inner ? ` · ${inner} sub-project${inner === 1 ? "" : "s"}` : "")));
  }));
}

/* Below a project's own tasks: the open tasks of every project inside it, one group per
   sub-project (deepest ones too, named by their path). Each group is a drop target that
   moves a task into that sub-project. */
function subTasksEl() {
  const p = currentProject();
  if (!p) return null;
  const q = state.query.trim().toLowerCase();
  const groups = [];
  const walk = (c, path) => {
    if (c.archived && !p.archived) return;
    const name = path ? `${path} › ${c.name}` : c.name;
    const mine = state.todos
      .filter((t) => t.project_id === c.id && !t.done && (q ? (t.title + " " + t.notes).toLowerCase().includes(q) : t.parent_id == null))
      .sort(byOpenOrder);
    if (mine.length) {
      groups.push(h("div", { class: "section sub-tasks", "data-drop": "project", "data-project": c.id },
        h("div", { class: "section-head" },
          h("a", { class: "sub-tasks-link", href: "#p" + c.id },
            h("span", { class: "dot", style: `background:${c.color}` }), name, " ›"),
          h("span", { class: "n" }, mine.length)),
        ...mine.map(itemEl)));
    }
    subProjectsOf(c.id).forEach((k) => walk(k, name));
  };
  subProjectsOf(p.id).forEach((c) => walk(c, ""));
  if (!groups.length) return null;
  return h("div", { class: "sub-tasks-all" }, h("div", { class: "sub-tasks-title" }, "In sub-projects"), ...groups);
}

/* A North Star's own page: the North Star itself as a card, then its tasks by label. */
function renderStarList(list, star, open, done) {
  const lane = (key, title, items, hint) => {
    const el = section(key, title, items, { drop: key, hint });
    el.dataset.parent = star.id;
    return el;
  };
  const parts = [
    h("div", { class: "star-self" }, todoEl(star, { self: true })),
    lane("urgent", "⚡ Urgent", open.filter((t) => t.label === "urgent"), "Nothing urgent here."),
    lane("none", "Tasks", open.filter((t) => !t.label), open.length ? "Nothing else." : "No tasks yet — add one above, or drag tasks onto this North Star."),
  ];
  if (done.length) parts.push(section("", "Completed", done, { collapsible: true }));
  list.replaceChildren(...parts);
  const focusEl = list.querySelector(".todo.open .e-title");
  if (focusEl && state.focusEditor) { focusEl.focus(); state.focusEditor = false; }
}

/* A North Star in a list: its row, then the tasks inside it, nested. */
function itemEl(t) {
  if (!isStar(t) || state.query) return todoEl(t);
  const kids = childrenOf(t.id);
  const collapsed = state.nsCollapsed.has(t.id);
  const adding = state.quickAdd === "n" + t.id;
  const inner = [];
  if (!collapsed && (kids.length || adding)) {
    const openKids = kids.filter((k) => !k.done).sort(byOpenOrder);
    const doneKids = kids.filter((k) => k.done);
    inner.push(h("div", { class: "ns-children" },
      openKids.map((k) => todoEl(k)), doneKids.map((k) => todoEl(k)),
      quickAddEl("n" + t.id, `★ ${t.title}`, { parent_id: t.id })));
  }
  return h("div", { class: "ns", "data-drop": "into", "data-parent": t.id }, todoEl(t, { kids }), ...inner);
}

function toggleStar(id) {
  if (state.nsCollapsed.has(id)) state.nsCollapsed.delete(id); else state.nsCollapsed.add(id);
  saveCollapsed();
  renderList();
}

/* A project subsection (or the tasks in no subsection, when s is null): a header with
   rename/reorder/delete, then the task's label groups. Every part is a drop target —
   the block itself keeps the label, each label group and header pill sets it. */
const LANES = [
  { key: "north_star", v: "north_star", title: "★ North Star" },
  { key: "urgent", v: "urgent", title: "⚡ Urgent" },
  { key: "none", v: null, title: "Unlabeled" },
];

function blockEl(s, todos) {
  const sid = s ? String(s.id) : "none";
  const collapsed = s && s.collapsed && !state.query;
  const name = s ? s.name : "No subsection";

  let headMain;
  if (s && state.renamingSection === s.id) {
    headMain = h("input", {
      class: "block-rename", value: s.name, maxlength: 200, "aria-label": "Subsection name", "data-autofocus": true,
      onkeydown: (e) => {
        if (e.key === "Enter") e.target.blur();
        if (e.key === "Escape") { state.renamingSection = null; renderList(); }
      },
      onblur: (e) => {
        if (state.renamingSection !== s.id) return;
        state.renamingSection = null;
        const v = e.target.value.trim();
        if (v && v !== s.name) patchSection(s.id, { name: v }); else renderList();
      },
    });
  } else {
    headMain = h("button", {
      class: "block-toggle", disabled: !s, title: s ? (collapsed ? "Expand" : "Collapse") : null,
      onclick: () => patchSection(s.id, { collapsed: !s.collapsed }),
    }, s && h("span", { class: "chev" }, "▾"), h("span", { class: "block-name" }, name), h("span", { class: "n" }, todos.length));
  }

  const pills = h("span", { class: "drop-pills" },
    LANES.map((l) => h("span", { class: `drop-pill ${l.key}`, "data-drop": l.key, "data-section": sid }, l.title)));

  const tools = s && h("span", { class: "block-tools" },
    h("button", { class: "icon-btn sm", title: "Rename", "aria-label": "Rename subsection", onclick: () => { state.renamingSection = s.id; renderList(); } }, "✎"),
    h("button", { class: "icon-btn sm", title: "Move up", "aria-label": "Move subsection up", onclick: () => patchSection(s.id, { move: -1 }) }, "↑"),
    h("button", { class: "icon-btn sm", title: "Move down", "aria-label": "Move subsection down", onclick: () => patchSection(s.id, { move: 1 }) }, "↓"),
    h("button", { class: "icon-btn sm", title: "Delete subsection", "aria-label": "Delete subsection", onclick: () => { state.confirmSection = s.id; renderList(); } }, "🗑"));

  const head = h("div", { class: "block-head" + (collapsed ? " collapsed" : "") }, headMain, pills, h("span", { class: "spacer" }), tools);

  const confirm = s && state.confirmSection === s.id && h("div", { class: "block-confirm" },
    h("span", {}, todos.length
      ? `Delete “${s.name}”? Its ${todos.length} open task${todos.length === 1 ? "" : "s"} move to No subsection.`
      : `Delete “${s.name}”?`),
    h("button", { class: "btn danger solid small", onclick: () => deleteSection(s) }, "Delete"),
    h("button", { class: "btn small", onclick: () => { state.confirmSection = null; renderList(); } }, "Cancel"));

  const lanes = [];
  if (!collapsed) {
    for (const l of LANES) {
      const items = todos.filter((t) => (t.label || null) === l.v);
      if (!items.length) continue;
      lanes.push(h("div", { class: "lane", "data-drop": l.key, "data-section": sid },
        h("div", { class: `lane-head ${l.key}` }, l.title), items.map(itemEl)));
    }
    if (!todos.length) lanes.push(h("div", { class: "section-hint" }, "Empty — drag tasks here, or add one."));
    if (s) lanes.push(quickAddEl("s" + s.id, s.name, { project_id: s.project_id, section_id: s.id }));
  }

  return h("div", { class: "block", "data-drop": "keep", "data-section": sid }, head, confirm, ...lanes);
}

function quickAddEl(key, name, fields) {
  if (state.quickAdd !== key) {
    return h("button", { class: "quick-add-btn", onclick: () => { state.quickAdd = key; renderList(); } }, "+ Add task");
  }
  return h("form", {
    class: "quick-add",
    onsubmit: async (e) => {
      e.preventDefault();
      const input = e.target.querySelector("input");
      const title = input.value.trim();
      if (!title) return;
      try {
        state.todos.unshift(await api("POST", "todos", { title, due_date: todayISO(), ...fields }));
        await refreshProjects();
        render();
      } catch (err) { fail(err); }
    },
  }, h("input", {
    placeholder: `Add to ${name}…  (Enter to add, Esc to close)`, maxlength: 500, "data-autofocus": true, "aria-label": `Add task to ${name}`,
    onkeydown: (e) => { if (e.key === "Escape") { state.quickAdd = null; renderList(); } },
    onblur: (e) => { if (!e.target.value.trim()) setTimeout(() => { if (state.quickAdd === key) { state.quickAdd = null; renderList(); } }, 150); },
  }));
}

function addSectionEl() {
  if (!state.addingSection) {
    return h("button", { class: "add-section-btn", onclick: startAddSection }, "+ Add subsection");
  }
  const p = currentProject();
  return h("form", {
    class: "add-section",
    onsubmit: async (e) => {
      e.preventDefault();
      const name = e.target.querySelector("input").value.trim();
      if (!name) return;
      try {
        state.sections.push(await api("POST", "sections", { project_id: p.id, name }));
        render();  // stays open so several can be added in a row
      } catch (err) { fail(err); }
    },
  },
    h("input", {
      placeholder: "Subsection name, e.g. Design", maxlength: 200, "data-autofocus": true, "aria-label": "New subsection name",
      onkeydown: (e) => { if (e.key === "Escape") { state.addingSection = false; renderList(); } },
    }),
    h("button", { class: "btn primary small" }, "Add"),
    h("button", { type: "button", class: "btn small", onclick: () => { state.addingSection = false; renderList(); } }, "Done"));
}

const checkSvg = () => {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.innerHTML = '<path d="M2.5 6.3l2.3 2.3 4.7-5" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
  return s;
};

function todoEl(t, opts = {}) {
  const isOpen = state.openId === t.id;
  const parent = t.parent_id != null ? todoById(t.parent_id) : null;
  // Show which North Star a task sits in wherever it isn't already drawn nested under it.
  const showParent = parent && (state.view === "urgent" || state.query) && !currentStar();
  const kids = opts.kids;
  const starMeta = kids && [
    kids.length
      ? h("button", { class: "meta-btn", title: state.nsCollapsed.has(t.id) ? "Show tasks" : "Hide tasks", onclick: () => toggleStar(t.id) },
          h("span", { class: "chev-s" + (state.nsCollapsed.has(t.id) ? " folded" : "") }, "▾"), progressEl(kids))
      : !t.done && h("button", { class: "meta-btn", onclick: () => { state.nsCollapsed.delete(t.id); saveCollapsed(); state.quickAdd = "n" + t.id; renderList(); } }, "+ Add tasks"),
    h("button", { class: "meta-btn open-link", onclick: () => go("n" + t.id) }, "Open ›"),
  ];
  const p = t.project_id != null ? projectById(t.project_id) : null;
  const due = dueInfo(t.due_date);
  const showProject = p && !/^p\d/.test(state.view) && !currentStar();
  const labelInfo = LABELS.find((l) => l.v === t.label);
  const showLabelPill = t.label && (state.view !== t.label) && (t.done || ["urgent", "north_star"].includes(state.view));

  const meta = h("div", { class: "meta" },
    starMeta,
    showParent && h("span", { class: "chip star-chip" }, "★ ", parent.title),
    showLabelPill && h("span", { class: `pill ${t.label}` }, labelInfo.icon, labelInfo.text),
    showProject && h("span", { class: "chip" }, h("span", { class: "dot", style: `background:${p.color}` }), p.name,
      t.section_id != null && sectionById(t.section_id) && ` › ${sectionById(t.section_id).name}`),
    due && !t.done && h("span", { class: `due ${due.cls}` }, "📅 " + due.text),
    t.repeat && !t.done && h("span", { class: "repeat", title: "Repeats — completing it makes the next one" }, "🔁 " + repeatText(t.repeat)),
    isNudge(t) && h("span", { class: "wait-chip nudge" }, `⏳ Pending since ${sinceText(t.waiting_since)} — still waiting?`),
    isNudge(t) && h("span", { class: "wait-acts" },
      h("button", { class: "meta-btn wait-btn arrived", title: "It came — complete it", onclick: () => toggleDone(t) }, "✓ Arrived"),
      WAITS.slice(1, 3).map(([n]) => h("button", { class: "meta-btn wait-btn", title: `Keep waiting ${n} more days`, onclick: () => startWaiting(t, n) }, `Wait +${n}d`)),
      h("button", { class: "meta-btn wait-btn", title: "Stop waiting — back to a normal task", onclick: () => stopWaiting(t) }, "Not pending")),
    isSnoozed(t) && h("span", { class: "wait-chip" }, `⏳ Pending since ${sinceText(t.waiting_since)} · checks in ${fmtDay(t.remind_on)}`),
    isSnoozed(t) && h("button", { class: "meta-btn wait-btn", title: "Stop waiting — back to a normal task", onclick: () => stopWaiting(t) }, "Not pending"),
    isBlocked(t) && h("button", { class: "meta-btn after-chip", title: "Waiting for this one to be done — click to open it", onclick: () => showTodo(blockerOf(t)) },
      "🔗 After “", shortTitle(blockerOf(t)), "”"),
    !t.done && waitersOf(t).length > 0 && h("span", { class: "after-chip next", title: "Done with this? These come back:\n" + waitersOf(t).map((x) => "• " + x.title).join("\n") },
      waitersOf(t).length === 1 ? `→ then “${shortTitle(waitersOf(t)[0])}”` : `→ then ${waitersOf(t).length} tasks`),
    t.notes && !isOpen && h("span", { title: t.notes }, "📝 Notes"),
    !isOpen && t.images?.length > 0 && thumbsEl(t, 4),
    h("span", { class: "made", title: "Made " + new Date(t.created_at.replace(" ", "T") + "Z").toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) }, "Made " + madeText(t)),
  );

  // Pending and the pushes sit in their own column at the right, so they line up row to row.
  const acts = !t.done && !opts.self && !isWaiting(t) && h("div", { class: "row-acts" },
    h("button", { class: "meta-btn pend-btn", title: `Waiting on it (a delivery, a reply)? It'll leave your lists and check in after ${WAITS.find(([n]) => n === state.waitDays)?.[1] || state.waitDays + " days"}`,
      onclick: () => startWaiting(t) }, "⏳ Pending"),
    h("span", { class: "push" }, PUSHES.map((n) =>
      h("button", { class: "meta-btn push-btn", title: `Push the due date ${n} day${n === 1 ? "" : "s"}`, onclick: () => pushDue(t, n) }, `+${n}d`))));

  const row = h("div", {
    class: "todo-row",
    onclick: (e) => { if (!e.target.closest(".check, .grip, .meta-btn, .thumb") && !dragJustEnded()) toggleOpen(t.id); },
    onpointerdown: (e) => pressTodo(e, t),
  },
    !isOpen && !opts.self && h("span", { class: "grip", title: "Drag to relabel, or onto a North Star to put it inside", "aria-hidden": "true" }, "⠿"),
    h("button", {
      class: "check", title: t.done ? "Mark as not done" : "Complete",
      "aria-label": t.done ? "Mark as not done" : "Complete",
      onclick: () => toggleDone(t),
    }, checkSvg()),
    h("div", { class: "todo-main" }, h("div", { class: "todo-title" }, t.title), meta),
    acts,
  );

  return h("div", { class: `todo ${t.label || ""}` + (t.done ? " done" : "") + (isNudge(t) ? " nudge" : "") + (isOpen ? " open" : "") + (t.parent_id != null ? " child" : ""), "data-id": t.id },
    row, isOpen && editorEl(t));
}

function editorEl(t) {
  const save = (fields) => patchTodo(t.id, fields);

  const title = h("input", {
    class: "e-title", value: t.title, maxlength: 500, "aria-label": "Title",
    onkeydown: (e) => {
      if (e.key === "Enter") { e.preventDefault(); e.target.blur(); closeEditor(); }
      if (e.key === "Escape") { e.target.value = t.title; closeEditor(); }
    },
    onchange: (e) => {
      const v = e.target.value.trim();
      if (!v) { e.target.value = t.title; return toast("A task needs a title"); }
      if (v !== t.title) save({ title: v });
    },
  });
  const notes = h("textarea", {
    placeholder: "Notes", "aria-label": "Notes",
    onchange: (e) => { if (e.target.value !== t.notes) save({ notes: e.target.value }); },
    onkeydown: (e) => { if (e.key === "Escape") closeEditor(); },
  });
  notes.value = t.notes;

  const seg = h("div", { class: "seg", role: "radiogroup", "aria-label": "Label" },
    LABELS.filter((l) => t.parent_id == null || l.v !== "north_star").map((l) => h("button", {
      type: "button", role: "radio", "data-v": l.v ?? "", "aria-checked": String((t.label || null) === l.v),
      onclick: () => save({ label: l.v }),
    }, l.icon && h("span", {}, l.icon), l.text)));

  const proj = h("select", { "aria-label": "Project", onchange: (e) => save({ project_id: e.target.value || null }) },
    h("option", { value: "" }, "No project (Inbox)"),
    projectOptions(),
    projectById(t.project_id)?.archived && h("option", { value: t.project_id }, `${projectById(t.project_id).name} (archived)`));
  proj.value = t.project_id == null ? "" : String(t.project_id);

  const tSecs = t.project_id != null ? sectionsOf(t.project_id) : [];
  const sec = tSecs.length > 0 && h("select", { "aria-label": "Subsection", onchange: (e) => save({ section_id: e.target.value || null }) },
    h("option", { value: "" }, "No subsection"),
    tSecs.map((s) => h("option", { value: s.id }, s.name)));
  if (sec) sec.value = t.section_id == null ? "" : String(t.section_id);

  // Which North Star this task sits inside (North Stars themselves can't be nested).
  const stars = state.todos.filter((x) => isStar(x) && x.id !== t.id && (!x.done || x.id === t.parent_id));
  const inside = !isStar(t) && stars.length > 0 && h("select", { "aria-label": "Inside North Star", onchange: (e) => save({ parent_id: e.target.value || null }) },
    h("option", { value: "" }, "Not inside a North Star"),
    stars.map((x) => h("option", { value: x.id }, `★ ${x.title}` + (x.project_id != null ? ` (${projectById(x.project_id)?.name})` : ""))));
  if (inside) inside.value = t.parent_id == null ? "" : String(t.parent_id);

  // Do after: wait for another open task (same project first). Can't wait for itself or
  // anything already waiting on it.
  const waitsOnMe = new Set();
  for (let more = [t.id]; more.length;) {
    const next = state.todos.filter((x) => more.includes(x.after_id) && !waitsOnMe.has(x.id)).map((x) => x.id);
    next.forEach((id) => waitsOnMe.add(id));
    more = next;
  }
  const canWaitFor = state.todos.filter((x) => x.id !== t.id && !waitsOnMe.has(x.id) && (!x.done || x.id === t.after_id) && isLive(x));
  const here = canWaitFor.filter((x) => x.project_id === t.project_id).sort((a, b) => a.title.localeCompare(b.title));
  const elsewhere = canWaitFor.filter((x) => x.project_id !== t.project_id).sort((a, b) => a.title.localeCompare(b.title));
  const optOf = (x) => h("option", { value: x.id }, "🔗 After: " + (x.title.length > 60 ? x.title.slice(0, 60) + "…" : x.title) + (x.done ? " (done)" : ""));
  const after = !t.done && h("select", { "aria-label": "Do after", title: "Waiting for another task? This one leaves your lists until that one is done",
    onchange: (e) => save({ after_id: e.target.value || null }) },
    h("option", { value: "" }, "Not waiting for another task"),
    here.length > 0 && h("optgroup", { label: projectById(t.project_id)?.name || "Inbox" }, here.map(optOf)),
    elsewhere.length > 0 && h("optgroup", { label: "Other projects" }, elsewhere.map(optOf)));
  if (after) after.value = t.after_id == null ? "" : String(t.after_id);

  const due = h("input", { type: "date", "aria-label": "Due date", value: t.due_date || "", onchange: (e) => save({ due_date: e.target.value || null }) });
  const repeat = repeatSelect(t.repeat, (v) => save({ repeat: v }));
  // Pending: check back in a while; once pending, the check-in day can be set exactly.
  const wait = !t.done && h("select", { "aria-label": "Pending", title: "Waiting on it? It leaves your lists until the check-in day",
    onchange: (e) => e.target.value ? save({ waiting_since: t.waiting_since || todayISO(), remind_on: addDays(todayISO(), Number(e.target.value)) })
                                    : save({ waiting_since: null, remind_on: null }) },
    h("option", { value: "" }, "Not pending"),
    WAITS.map(([n, text]) => h("option", { value: n }, `⏳ Pending — check in ${text}`)),
    isWaiting(t) && h("option", { value: "keep" }, `⏳ Pending — checks in ${fmtDay(t.remind_on || todayISO())}`));
  if (wait) wait.value = isWaiting(t) ? "keep" : "";
  const waitOn = isWaiting(t) && h("input", { type: "date", "aria-label": "Check in on", title: "The day it comes back to ask", value: t.remind_on || "",
    onchange: (e) => e.target.value && save({ remind_on: e.target.value }) });
  const clearDue = t.due_date && h("button", { class: "btn ghost small", type: "button", onclick: () => save({ due_date: null }) }, "Clear date");

  const created = new Date(t.created_at.replace(" ", "T") + "Z");
  const stamp = t.done && t.completed_at
    ? `Completed ${new Date(t.completed_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
    : `Created ${created.toLocaleDateString(undefined, { dateStyle: "medium" })}`;

  // Images: 📎 Attach, paste into the editor, or drop files onto it.
  const picker = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true,
    onchange: (e) => { uploadImages(t, [...e.target.files]); e.target.value = ""; } });
  const images = h("div", { class: "e-images" },
    t.images.map((img, i) => h("div", { class: "e-image" },
      h("img", { class: "thumb", src: imageUrl(img), alt: img.name || "Image", draggable: "false", loading: "lazy",
        onclick: () => showImage(t, i) }),
      h("button", { class: "e-image-x", type: "button", title: "Remove image", "aria-label": "Remove image", onclick: () => removeImage(t, img) }, "×"))),
    h("button", { class: "e-attach", type: "button", onclick: () => picker.click() }, "📎 Attach image"),
    picker);

  return h("div", { class: "editor", onclick: (e) => e.stopPropagation(),
    onpaste: (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
      if (files.length) { e.preventDefault(); uploadImages(t, files); }
    },
    ondragover: (e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); e.currentTarget.classList.add("drop-files"); } },
    ondragleave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("drop-files"); },
    ondrop: (e) => {
      e.currentTarget.classList.remove("drop-files");
      const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith("image/"));
      if (files.length) { e.preventDefault(); uploadImages(t, files); }
    } },
    title, notes, images,
    h("div", { class: "editor-opts" }, seg, proj, sec, inside, due, clearDue, repeat, wait, waitOn, after),
    breakdownEl(t),
    h("div", { class: "editor-actions" },
      h("span", { class: "stamp" }, stamp),
      h("span", { class: "spacer" }),
      state.ai && !t.done && state.breakdown?.id !== t.id && h("button", { class: "btn ghost small ai-btn", type: "button",
        title: "Have Claude suggest the steps — you pick which to add", onclick: () => breakDown(t) }, "✨ Break down"),
      h("button", { class: "btn danger ghost small", type: "button", onclick: () => deleteTodo(t) }, "Delete"),
      h("button", { class: "btn small", type: "button", onclick: () => toggleDone(t) }, t.done ? "Mark not done" : "Complete"),
      h("button", { class: "btn primary small", type: "button", onclick: closeEditor }, "Done")));
}

/* ✨ Break down: Claude suggests the steps for a vague task; you edit, untick and add them.
   They go inside it when it's a North Star (or inside its North Star), else beside it in its
   project and subsection — or, ticked, inside it, which makes it a North Star. */
async function breakDown(t) {
  document.activeElement?.blur?.();  // save any typing first
  state.breakdown = { id: t.id, loading: true };
  renderList();
  try {
    const { steps } = await api("POST", "ai/breakdown", { id: t.id });
    if (state.breakdown?.id !== t.id) return;
    if (!steps.length) { state.breakdown = null; renderList(); return toast("Claude didn't come up with any steps"); }
    state.breakdown = { id: t.id, steps: steps.map((title) => ({ title, on: true })), into: false };
  } catch (err) {
    state.breakdown = null;
    fail(err);
  }
  renderList();
}

function breakdownEl(t) {
  const b = state.breakdown;
  if (!b || b.id !== t.id) return null;
  if (b.loading) return h("div", { class: "breakdown" }, h("div", { class: "breakdown-head" }, "✨ Claude is working out the steps…"));
  const star = isStar(t) ? t : t.parent_id != null ? todoById(t.parent_id) : null;
  const n = b.steps.filter((x) => x.on && x.title.trim()).length;
  const addBtn = h("button", { class: "btn primary small", type: "button", disabled: !n, onclick: () => addSteps(t) }, n === 1 ? "Add 1 task" : `Add ${n} tasks`);
  const recount = () => {
    const k = b.steps.filter((x) => x.on && x.title.trim()).length;
    addBtn.disabled = !k;
    addBtn.textContent = k === 1 ? "Add 1 task" : `Add ${k} tasks`;
  };
  return h("div", { class: "breakdown" },
    h("div", { class: "breakdown-head" }, "✨ Suggested steps — edit or untick any, then add."),
    b.steps.map((x, i) => h("label", { class: "breakdown-step" },
      h("input", { type: "checkbox", checked: x.on, "aria-label": `Add step ${i + 1}`, onchange: (e) => { x.on = e.target.checked; recount(); } }),
      h("input", { type: "text", value: x.title, maxlength: 500, "aria-label": `Step ${i + 1}`, oninput: (e) => { x.title = e.target.value; recount(); } }))),
    star
      ? h("div", { class: "breakdown-into" }, `They'll go inside ★ ${star.title}.`)
      : h("label", { class: "breakdown-into" },
          h("input", { type: "checkbox", checked: b.into, onchange: (e) => { b.into = e.target.checked; } }),
          "Put them inside this task (makes it a ★ North Star)"),
    h("div", { class: "breakdown-actions" }, addBtn,
      h("button", { class: "btn small", type: "button", onclick: () => { state.breakdown = null; renderList(); } }, "Cancel")));
}

async function addSteps(t) {
  const b = state.breakdown;
  const steps = b.steps.map((x) => x.title.trim()).filter((x, i) => x && b.steps[i].on);
  const star = isStar(t) ? t : t.parent_id != null ? todoById(t.parent_id) : null;
  const before = { label: t.label };
  const made = [];
  let relabeled = false;
  try {
    if (!star && b.into) { await api("PATCH", `todos/${t.id}`, { label: "north_star" }); relabeled = true; }
    const where = star ? { parent_id: star.id } : b.into ? { parent_id: t.id } : { project_id: t.project_id, section_id: t.section_id };
    for (const title of steps) made.push(await api("POST", "todos", { title, due_date: t.due_date || todayISO(), ...where }));
  } catch (err) { fail(err); }
  state.breakdown = null;
  await load();
  if (!made.length) return;
  toast(`Added ${made.length} step${made.length === 1 ? "" : "s"}`, { label: "Undo", run: async () => {
    try {
      for (const k of made) await api("DELETE", `todos/${k.id}`).catch(() => {});
      if (relabeled) await api("PATCH", `todos/${t.id}`, before);
      await load();
    } catch (err) { fail(err); }
  } });
}

/* The Pending page: what's back to ask first, then everything still out, soonest first. */
function renderWaiting(list) {
  const todos = viewTodos();
  const nudges = todos.filter(isNudge).sort((a, b) => (a.remind_on || "").localeCompare(b.remind_on || ""));
  const out = todos.filter(isSnoozed).sort((a, b) => a.remind_on.localeCompare(b.remind_on));
  if (!todos.length) {
    list.replaceChildren(h("div", { class: "empty" }, h("div", { class: "big" }, "⏳"),
      state.query ? "No pending tasks match that filter." : "Nothing pending.",
      !state.query && h("div", { class: "plan-sub" }, "Waiting on a delivery or a reply? Click ⏳ Pending on the task.")));
    return;
  }
  list.replaceChildren(
    nudges.length ? section("nudge", "Still waiting? Check on these", nudges) : "",
    section("", "Waiting", out, { hint: "Nothing else out." }));
}

/* ---------- Plan today ----------
   Overdue tasks (and, if you like, ones with no date), one at a time, oldest first. Each gets
   a decision — today, a push, done, no date, delete, or skip — and the next one comes up. */
function planQueue(skipSeen = true) {
  const today = todayISO();
  const open = state.todos.filter((t) => !t.done && isLive(t) && !isBlocked(t) && !(skipSeen && state.planSeen.has(t.id)));
  const nudges = open.filter(isNudge).sort((a, b) => (a.remind_on || "").localeCompare(b.remind_on || "") || a.id - b.id);
  const overdue = open.filter((t) => !isWaiting(t) && t.due_date && t.due_date < today)
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
  const undated = state.planUndated ? open.filter((t) => !isWaiting(t) && !t.due_date).sort((a, b) => a.id - b.id) : [];
  return [...nudges, ...overdue, ...undated];
}

// Do something to the task in front of you; it leaves the queue, and Undo puts it back.
async function planAct(t, fields, msg) {
  const before = Object.fromEntries(Object.keys(fields).map((k) => [k, k === "done" ? !!t[k] : t[k]]));
  state.planSeen.add(t.id);
  renderList();
  await patchTodo(t.id, fields);
  toast(msg, { label: "Undo", run: async () => { state.planSeen.delete(t.id); await patchTodo(t.id, before); } });
}
const planDue = (t, n) => planAct(t, { due_date: addDays(todayISO(), n) }, n === 0 ? "Moved to today" : `Pushed to ${fmtDay(addDays(todayISO(), n))}`);
const planWait = (t, n) => planAct(t, { remind_on: addDays(todayISO(), n) }, `Still pending — back ${fmtDay(addDays(todayISO(), n))}`);
const planSkip = (t) => { state.planSeen.add(t.id); renderList(); renderSidebar(); };

function renderPlan(list) {
  const queue = planQueue();
  const today = todayISO();
  const dueToday = state.todos.filter((t) => !t.done && isLive(t) && !isAway(t) && t.due_date === today).sort(byOpenOrder);
  const todayList = section("", "On today's list", dueToday, { hint: "Nothing due today yet." });
  const t = queue[0];
  if (!t) {
    list.replaceChildren(h("div", { class: "empty plan-empty" }, h("div", { class: "big" }, "🌤"),
      state.planSeen.size ? "All planned. Nice." : "Nothing overdue.",
      !state.planUndated && h("div", { class: "plan-sub" }, "Tasks without a date can go through here too — ",
        h("button", { class: "link-btn", onclick: () => { state.planUndated = true; saveCollapsed(); render(); } }, "include them"), ".")),
      todayList);
    return;
  }
  const done = state.planSeen.size;
  const total = done + queue.length;
  const days = t.due_date ? Math.round((new Date(today + "T00:00") - new Date(t.due_date + "T00:00")) / 86400000) : null;
  const p = t.project_id != null ? projectById(t.project_id) : null;
  const sec = t.section_id != null ? sectionById(t.section_id) : null;
  const parent = t.parent_id != null ? todoById(t.parent_id) : null;
  const labelInfo = LABELS.find((l) => l.v === t.label);
  const key = (k) => h("kbd", {}, k);
  const btn = (text, k, run, cls = "") => h("button", { class: `btn plan-btn ${cls}`, type: "button", onclick: run }, text, k && key(k));
  const pick = h("input", { type: "date", class: "plan-date", "aria-label": "Pick a date", min: today,
    onchange: (e) => e.target.value && planAct(t, { due_date: e.target.value }, `Moved to ${fmtDay(e.target.value)}`) });

  list.replaceChildren(
    h("div", { class: "plan-progress" },
      h("span", {}, `${queue.length} to go`), h("span", { class: "bar" }, h("span", { style: `width:${Math.round(done / total * 100)}%` })),
      h("span", { class: "n" }, `${done} of ${total} planned`)),
    h("div", { class: `plan-card ${t.label || ""}` },
      h("div", { class: "plan-when " + (isNudge(t) ? "nudge" : days != null ? "overdue" : "") },
        isNudge(t) ? `⏳ Pending since ${sinceText(t.waiting_since)} — still waiting?`
          : days == null ? "No due date" : days === 1 ? "Was due yesterday" : `Was due ${fmtDay(t.due_date)} · ${days} days ago`),
      h("div", { class: "plan-title" }, t.title),
      h("div", { class: "meta" },
        t.label && h("span", { class: `pill ${t.label}` }, labelInfo.icon, labelInfo.text),
        parent && h("span", { class: "chip star-chip" }, "★ ", parent.title),
        h("span", { class: "chip" }, h("span", { class: "dot", style: `background:${p ? p.color : "var(--faint)"}` }), p ? p.name : "Inbox", sec && ` › ${sec.name}`),
        t.repeat && h("span", { class: "repeat" }, "🔁 " + repeatText(t.repeat)),
        t.images?.length > 0 && thumbsEl(t, 6),
        h("span", { class: "made" }, "Made " + madeText(t))),
      t.notes && h("div", { class: "plan-notes" }, t.notes.length > 280 ? t.notes.slice(0, 280) + " …" : t.notes),
      isNudge(t) ? [
        h("div", { class: "plan-actions" },
          btn("✓ Arrived", "X", () => planAct(t, { done: true }, "Done — it arrived"), "primary"),
          btn("Wait +1d", "1", () => planWait(t, 1)),
          btn("Wait +3d", "3", () => planWait(t, 3)),
          btn("Wait +7d", "7", () => planWait(t, 7))),
        h("div", { class: "plan-actions" },
          btn("Not pending — do it today", "T", () => planAct(t, { waiting_since: null, remind_on: null, due_date: today }, "No longer pending — on today's list")),
          btn("Skip", "S", () => planSkip(t)),
          h("span", { class: "spacer" }),
          btn("Delete", "⌫", () => { state.planSeen.add(t.id); deleteTodo(t); }, "danger ghost")),
      ] : [
      h("div", { class: "plan-actions" },
        btn("Today", "T", () => planDue(t, 0), "primary"),
        btn("+1d", "1", () => planDue(t, 1)),
        btn("+3d", "3", () => planDue(t, 3)),
        btn("+7d", "7", () => planDue(t, 7)),
        pick),
      h("div", { class: "plan-actions" },
        btn("✓ Done", "X", () => planAct(t, { done: true }, t.repeat ? "Done — the next one is on its way" : "Done"), "done"),
        t.due_date && btn("No date", "0", () => planAct(t, { due_date: null }, "Date cleared")),
        btn("Skip", "S", () => planSkip(t)),
        h("span", { class: "spacer" }),
        btn("Delete", "⌫", () => { state.planSeen.add(t.id); deleteTodo(t); }, "danger ghost"))]),
    todayList);
}

// Plan today's keys: T, 1, 3, 7, X, 0, S (or →), Delete.
function planKey(e) {
  const t = planQueue()[0];
  if (!t) return false;
  const k = e.key.toLowerCase();
  if (isNudge(t)) {
    if (k === "x") planAct(t, { done: true }, "Done — it arrived");
    else if (k === "1" || k === "3" || k === "7") planWait(t, Number(k));
    else if (k === "t") planAct(t, { waiting_since: null, remind_on: null, due_date: todayISO() }, "No longer pending — on today's list");
    else if (k === "s" || k === "arrowright") planSkip(t);
    else if (k === "delete" || k === "backspace") { state.planSeen.add(t.id); deleteTodo(t); }
    else return false;
    e.preventDefault();
    return true;
  }
  if (k === "t") planDue(t, 0);
  else if (k === "1" || k === "3" || k === "7") planDue(t, Number(k));
  else if (k === "x") planAct(t, { done: true }, t.repeat ? "Done — the next one is on its way" : "Done");
  else if (k === "0" && t.due_date) planAct(t, { due_date: null }, "Date cleared");
  else if (k === "s" || k === "arrowright") planSkip(t);
  else if (k === "delete" || k === "backspace") { state.planSeen.add(t.id); deleteTodo(t); }
  else return false;
  e.preventDefault();
  return true;
}

/* ---------- images ---------- */
const imageUrl = (img) => `/api/images/${img.id}`;

// A task's first few images as small thumbnails (click one to see it big).
function thumbsEl(t, max) {
  const more = t.images.length - max;
  return h("span", { class: "thumbs" },
    t.images.slice(0, max).map((img, i) => h("img", { class: "thumb", src: imageUrl(img), alt: img.name || "Image", draggable: "false", loading: "lazy",
      title: img.name || "Image", onclick: () => showImage(t, i) })),
    more > 0 && h("button", { class: "meta-btn thumb-more", onclick: () => showImage(t, max) }, `+${more}`));
}

// Big photos are scaled down before they're sent (longest side 2400px), so the list stays quick.
const MAX_SIDE = 2400;
async function shrink(file) {
  if (file.type === "image/gif") return file;  // keep animations
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size <= 3 * 1024 * 1024) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const type = file.type === "image/png" && file.size <= 3 * 1024 * 1024 ? "image/png" : "image/jpeg";
    const blob = await new Promise((r) => c.toBlob(r, type, 0.85));
    return blob && blob.size < file.size ? blob : file;
  } catch { return file; }  // can't decode it here; let the server judge it
}

async function uploadImages(t, files) {
  if (!files.length) return;
  document.activeElement?.blur?.();  // save any typing first; the editor redraws with the images
  toast(files.length === 1 ? "Attaching image…" : `Attaching ${files.length} images…`);
  let added = 0;
  for (const file of files) {
    try {
      const body = await shrink(file);
      const res = await fetch(`/api/todos/${t.id}/images`, {
        method: "POST", body,
        headers: { "content-type": body.type || file.type, "x-name": encodeURIComponent(file.name || "") },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
      added++;
    } catch (err) { fail(err); }
  }
  if (!added) return;
  replaceTodo(await api("GET", `todos/${t.id}`));
  render();
  toast(added === 1 ? "Image attached" : `${added} images attached`);
}

async function removeImage(t, img) {
  document.activeElement?.blur?.();
  try {
    await api("DELETE", `images/${img.id}`);
    replaceTodo(await api("GET", `todos/${t.id}`));
    render();
    toast("Image removed", { label: "Undo", run: async () => {
      try {
        await api("PATCH", `images/${img.id}`, { todo_id: t.id });
        replaceTodo(await api("GET", `todos/${t.id}`));
        render();
      } catch (err) { fail(err); }
    } });
  } catch (err) { fail(err); }
}

// The viewer: one of a task's images, big. ← / → step through them; Esc or a click closes it.
let viewing = null;
function showImage(t, i) {
  const imgs = todoById(t.id)?.images || t.images;
  if (!imgs.length) return;
  viewing = { t, i: (i + imgs.length) % imgs.length };
  const img = imgs[viewing.i];
  $("#viewer-img").src = imageUrl(img);
  $("#viewer-img").alt = img.name || "Image";
  $("#viewer-cap").textContent = `${t.title}` + (imgs.length > 1 ? ` · ${viewing.i + 1} of ${imgs.length}` : "");
  $("#viewer-open").href = imageUrl(img);
  $("#viewer-prev").hidden = $("#viewer-next").hidden = imgs.length < 2;
  if (!$("#viewer").open) $("#viewer").showModal();
}
$("#viewer").addEventListener("click", (e) => { if (!e.target.closest("button, a")) $("#viewer").close(); });
$("#viewer-prev").addEventListener("click", () => showImage(viewing.t, viewing.i - 1));
$("#viewer-next").addEventListener("click", () => showImage(viewing.t, viewing.i + 1));
$("#viewer").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") showImage(viewing.t, viewing.i - 1);
  if (e.key === "ArrowRight") showImage(viewing.t, viewing.i + 1);
});

/* ---------- actions ---------- */
function go(view) {
  state.view = view;
  state.openId = null;
  state.addingSection = false;
  state.quickAdd = state.renamingSection = state.confirmSection = null;
  if (view !== "urgent" && view !== "north_star" && ["urgent", "north_star"].includes(state.newLabel)) state.newLabel = null;
  window.scrollTo(0, 0);
  $("#sidebar").classList.remove("show");
  render();
  if ($("#dump-text").value.trim()) previewDump(); // free-form lines default to the page's project
}

// Jump to a task (from a 🔗 chip): its North Star's or project's page, with it open.
function showTodo(x) {
  if (!x) return;
  go(x.parent_id != null && isStar(todoById(x.parent_id)) ? "n" + x.parent_id : x.project_id != null ? "p" + x.project_id : "inbox");
  state.openId = x.id;
  renderList();
  document.querySelector(`.todo[data-id="${x.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

function toggleOpen(id) {
  // Commit any pending edit in the editor we're leaving before re-rendering.
  document.activeElement?.blur?.();
  state.openId = state.openId === id ? null : id;
  state.focusEditor = state.openId != null;
  renderList();
}

function closeEditor() {
  document.activeElement?.blur?.();
  state.openId = null;
  renderList();
}

function replaceTodo(updated) {
  state.todos = state.todos.map((t) => (t.id === updated.id ? updated : t));
}

async function setArchived(p, archived) {
  try {
    await api("PATCH", `projects/${p.id}`, { archived });
    await refreshProjects();
    render();
    toast(archived ? `Archived “${p.name}”` : `Unarchived “${p.name}”`, { label: "Undo", run: () => setArchived(p, !archived) });
  } catch (err) { fail(err); }
}

async function refreshProjects() {
  state.projects = await api("GET", "projects");
}

async function patchTodo(id, fields) {
  try {
    const prev = todoById(id);
    // Completing a repeating task makes the next one; the server dates it from your today.
    const { repeat_next, ...row } = await api("PATCH", `todos/${id}`, "done" in fields ? { ...fields, today: todayISO() } : fields);
    replaceTodo(row);
    if ("project_id" in fields || "parent_id" in fields) {
      // Children may have moved with their North Star; take the server's word for everything.
      const data = await api("GET", "state");
      Object.assign(state, { projects: data.projects, sections: data.sections, todos: data.todos });
    } else if ("done" in fields) {
      // The repeat copy it made comes back with it; un-completing takes that copy away (if still open).
      if (repeat_next && !todoById(repeat_next.id)) state.todos.unshift(repeat_next);
      if (prev?.repeat_next_id != null && row.repeat_next_id == null)
        state.todos = state.todos.filter((t) => t.id !== prev.repeat_next_id || t.done);
    }
    render();
  } catch (err) {
    fail(err);
    load().catch(() => {});  // undo any optimistic change the server refused
  }
}

function startAddSection() {
  state.addingSection = true;
  renderList();
}

async function patchSection(id, fields) {
  try {
    const updated = await api("PATCH", `sections/${id}`, fields);
    // A move renumbers its neighbours too, so refetch rather than patch locally.
    if ("move" in fields) state.sections = await api("GET", "sections");
    else state.sections = state.sections.map((s) => (s.id === id ? updated : s));
    render();
  } catch (err) { fail(err); }
}

async function deleteSection(s) {
  try {
    await api("DELETE", `sections/${s.id}`);
    state.confirmSection = null;
    await load();
    toast(`Deleted subsection “${s.name}”`);
  } catch (err) { fail(err); }
}

async function toggleDone(t) {
  const done = !t.done;
  // Optimistic: flip it locally first so the click feels instant.
  replaceTodo({ ...t, done: done ? 1 : 0, completed_at: done ? new Date().toISOString() : null });
  renderList();
  await patchTodo(t.id, { done });
  const next = done && t.repeat ? todoById(todoById(t.id)?.repeat_next_id) : null;
  const freed = done ? waitersOf(t) : [];
  const upNext = freed.length === 1 ? ` — up next: “${shortTitle(freed[0])}”` : freed.length ? ` — ${freed.length} tasks up next` : "";
  if (done) toast((next ? `Completed — next one due ${fmtDay(next.due_date)}` : "Completed") + upNext, { label: "Undo", run: () => patchTodo(t.id, { done: false }) });
}

async function deleteTodo(t) {
  const kids = childrenOf(t.id);
  const waiters = state.todos.filter((x) => x.after_id === t.id).map((x) => x.id);  // freed now; Undo links them back
  try {
    await api("DELETE", `todos/${t.id}`);
    state.todos = state.todos.filter((x) => x.id !== t.id && x.parent_id !== t.id);
    if (state.view === "n" + t.id) state.view = t.project_id != null && projectById(t.project_id) ? "p" + t.project_id : "all";
    state.openId = null;
    await refreshProjects();
    render();
    const short = t.title.length > 40 ? t.title.slice(0, 40) + "…" : t.title;
    toast(kids.length ? `Deleted “${short}” and ${kids.length} task${kids.length === 1 ? "" : "s"} inside` : `Deleted “${short}”`, {
      label: "Undo",
      run: async () => {
        try {
          const restored = await api("POST", "todos", {
            title: t.title, notes: t.notes, label: t.label, due_date: t.due_date, repeat: t.repeat,
            waiting_since: t.waiting_since, remind_on: t.remind_on,
            project_id: projectById(t.project_id) ? t.project_id : null,
            section_id: projectById(t.project_id) && sectionById(t.section_id) ? t.section_id : null,
            parent_id: isStar(todoById(t.parent_id)) ? t.parent_id : null,
            image_ids: (t.images || []).map((i) => i.id),
            // Finished ones come back finished, without making their repeat copy a second time.
            done: !!t.done, completed_at: t.completed_at, repeat_next_id: t.repeat_next_id,
            after_id: todoById(t.after_id) ? t.after_id : null,
          });
          for (const w of waiters) if (todoById(w)) await api("PATCH", `todos/${w}`, { after_id: restored.id });
          for (const k of kids) {
            await api("POST", "todos", { title: k.title, notes: k.notes, label: k.label, due_date: k.due_date, parent_id: restored.id,
              repeat: k.repeat, waiting_since: k.waiting_since, remind_on: k.remind_on,
              done: !!k.done, completed_at: k.completed_at, repeat_next_id: k.repeat_next_id,
              image_ids: (k.images || []).map((i) => i.id) });
          }
          await load();
        } catch (err) { fail(err); }
      },
    });
  } catch (err) { fail(err); }
}

$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#new-title");
  const title = input.value.trim();
  if (!title) return input.focus();
  const p = currentProject();
  const star = currentStar();
  try {
    const repeat = $("#new-repeat").value || null;
    const todo = await api("POST", "todos", star ? { title, label: state.newLabel, parent_id: star.id, due_date: $("#new-due").value || null, repeat } : {
      title, repeat,
      label: state.newLabel,
      project_id: p ? p.id : $("#new-project-select").value || null,
      section_id: p ? $("#new-section-select").value || null : null,
      due_date: $("#new-due").value || null,
    });
    state.todos.unshift(todo);
    await refreshProjects();
    input.value = "";
    $("#new-due").value = todayISO();  // new tasks are due today unless you pick otherwise
    $("#new-repeat").replaceWith(repeatSelect(null, () => {}, { id: "new-repeat" }));
    // A task added from Inbox into a project would vanish from view; say where it went.
    if (state.view === "inbox" && todo.project_id != null) toast(`Added to ${projectById(todo.project_id)?.name}`);
    render();
    input.focus();
  } catch (err) { fail(err); }
});

/* ---------- free-form notes ----------
   Each line becomes a task; the server works out its project (by category, e.g.
   “clean toilet” → domestic), label and due date. The preview is the server's own
   parse, so what you see is what gets added — and each line's project and subsection
   can be changed there before adding. */
let dumpTimer, dumpSeq = 0, dumpItems = [];
// Claude's reading of the notes (✨ Read with Claude): added as shown, until the notes are edited.
let dumpAI = null;
// Per-line picks, keyed by the line's task title so they survive further typing:
// { project: "auto" | "inbox" | id, section: id | null, label: "auto" | "urgent" | "north_star" | null }.
const dumpChoices = new Map();
const dumpKey = (it) => it.title.toLowerCase();
const dumpOpen = (open) => {
  $("#dump-body").hidden = !open;
  $("#dump-toggle").setAttribute("aria-expanded", String(open));
  $("#dump").classList.toggle("collapsed", !open);
  try { localStorage.setItem("todo.dumpOpen", open ? "1" : ""); } catch {}
};
$("#dump-toggle").addEventListener("click", () => {
  const open = $("#dump-body").hidden;
  dumpOpen(open);
  if (open) $("#dump-text").focus();
});
try { dumpOpen(!!localStorage.getItem("todo.dumpOpen")); } catch { dumpOpen(false); }

// Where a previewed line will go: the pick if there is one, else the server's guess.
function dumpTarget(it) {
  const c = { project: "auto", section: null, label: "auto", ...dumpChoices.get(dumpKey(it)) };
  let pid = c.project === "auto" ? it.project_id : c.project === "inbox" ? null : c.project;
  if (pid != null && (!projectById(pid) || projectById(pid).archived)) { c.project = "auto"; pid = it.project_id; }
  const section = pid != null && c.section != null && sectionsOf(pid).some((x) => x.id === c.section) ? c.section : null;
  const label = c.label === "auto" ? it.label : c.label;
  return { choice: c, pid, section, label };
}

function setDumpChoice(it, patch) {
  const { choice } = dumpTarget(it);
  const next = { ...choice, ...patch };
  if (next.project === "auto" && next.section == null && next.label === "auto") dumpChoices.delete(dumpKey(it));
  else dumpChoices.set(dumpKey(it), next);
  renderDumpPreview();
}

function dumpItemEl(it) {
  const { choice, pid, section, label } = dumpTarget(it);
  const p = pid != null ? projectById(pid) : null;
  const due = dueInfo(it.due_date);
  const autoName = it.project_name ? it.project_name + (it.new_project ? " (new)" : "") : "Inbox";
  const autoInbox = it.project_id == null && !it.new_project;
  const projSel = h("select", {
      class: "dump-pick", "aria-label": `Project for “${it.title}”`,
      onchange: (e) => {
        const v = e.target.value;
        setDumpChoice(it, { project: v === "auto" || v === "inbox" ? v : Number(v), section: null });
      } },
    h("option", { value: "auto" }, "✨ " + autoName),
    !autoInbox && h("option", { value: "inbox" }, "📥 Inbox"),
    ...projectTree().map(({ p: x, depth }) => h("option", { value: x.id }, "\u00a0\u00a0".repeat(depth) + x.name)));
  // When the guess is the Inbox anyway, picking Inbox is the same as the guess.
  projSel.value = autoInbox && choice.project === "inbox" ? "auto" : String(choice.project);
  const secs = pid != null ? sectionsOf(pid) : [];
  let secSel = null;
  if (secs.length) {
    secSel = h("select", {
        class: "dump-pick", "aria-label": `Subsection for “${it.title}”`,
        onchange: (e) => setDumpChoice(it, { section: e.target.value ? Number(e.target.value) : null }) },
      h("option", { value: "" }, "No subsection"),
      ...secs.map((x) => h("option", { value: x.id }, x.name)));
    secSel.value = section == null ? "" : String(section);
  }
  // Urgency: the words' guess (“!”, “urgent”, “asap”) until you pick one.
  const labelSel = h("select", {
      class: `dump-pick label-pick ${label || ""}`, "aria-label": `Urgency for “${it.title}”`,
      onchange: (e) => setDumpChoice(it, { label: e.target.value === "" ? null : e.target.value }) },
    h("option", { value: "" }, "Not urgent"),
    h("option", { value: "urgent" }, "⚡ Urgent"),
    h("option", { value: "north_star" }, "★ North Star"));
  labelSel.value = label || "";
  return h("div", { class: "dump-item" },
    it.after_prev && h("span", { class: "after-chip", title: "Starts with “then”: waits for the task above until it's done" }, "🔗 after the one above"),
    h("span", { class: "dump-title" }, it.title),
    labelSel,
    due && h("span", { class: `due ${due.cls}` }, "📅 " + due.text),
    it.repeat && h("span", { class: "repeat" }, "🔁 " + repeatText(it.repeat)),
    h("span", { class: "dump-where" },
      h("span", { class: "dot", style: `background:${p ? p.color : "var(--faint)"}` }),
      projSel, secSel));
}

function renderDumpPreview() {
  $("#dump-preview").replaceChildren(
    dumpAI && h("div", { class: "dump-ai-note" }, "✨ Read by Claude — check each line, then add. Editing the notes goes back to the usual rules."),
    ...dumpItems.map(dumpItemEl));
  $("#dump-ai").hidden = !state.ai || !$("#dump-text").value.trim();
  $("#dump-add").disabled = !dumpItems.length;
  $("#dump-add").textContent = !dumpItems.length ? "Add tasks" : dumpItems.length === 1 ? "Add 1 task" : `Add ${dumpItems.length} tasks`;
}

async function previewDump() {
  const text = $("#dump-text").value;
  const seq = ++dumpSeq;
  dumpAI = null;
  if (!text.trim()) { dumpItems = []; dumpChoices.clear(); renderDumpPreview(); return; }
  try {
    const { items } = await api("POST", "capture", { text, dry: true, project_id: currentProject()?.id, default_due: todayISO() });
    if (seq !== dumpSeq) return;
    dumpItems = items;
    renderDumpPreview();
  } catch (err) { fail(err); }
}

async function readDumpWithClaude() {
  const text = $("#dump-text").value;
  if (!text.trim()) return;
  const btn = $("#dump-ai");
  btn.disabled = true;
  btn.textContent = "✨ Reading…";
  const seq = ++dumpSeq;  // a rules preview still in flight mustn't replace this
  try {
    const { items } = await api("POST", "ai/capture", { text, today: todayISO(), project_id: currentProject()?.id });
    if (seq !== dumpSeq) return;
    if (!items.length) return toast("Claude didn't find any tasks in that");
    dumpChoices.clear();
    dumpAI = dumpItems = items;
    renderDumpPreview();
  } catch (err) { fail(err); }
  finally { btn.disabled = false; btn.textContent = "✨ Read with Claude"; }
}

// Claude's tasks go in as shown in the preview (with any picks made there).
async function submitDumpAI() {
  const items = dumpAI;
  const added = [];
  try {
    for (const it of items) {
      const { pid, section, label } = dumpTarget(it);
      added.push(await api("POST", "todos", { title: it.title, label, due_date: it.due_date ?? todayISO(), repeat: it.repeat,
        project_id: pid, section_id: section }));
    }
  } catch (err) {
    // Keep what didn't go in, so it can be tried again.
    fail(err);
    dumpAI = dumpItems = items.slice(added.length);
    renderDumpPreview();
    if (added.length) await load();
    return;
  }
  $("#dump-text").value = "";
  dumpChoices.clear();
  await previewDump();
  await load();
  toast(`Added ${added.length} task${added.length === 1 ? "" : "s"}`, { label: "Undo", run: async () => {
    for (const t of added) await api("DELETE", `todos/${t.id}`).catch(() => {});
    await load();
  } });
}

async function submitDump() {
  const text = $("#dump-text").value;
  if (!text.trim()) return;
  if (dumpAI) return submitDumpAI();
  try {
    // Line up the picks with the lines as the server parses them right now.
    const here = currentProject()?.id;
    const { items: parsed } = await api("POST", "capture", { text, dry: true, project_id: here, default_due: todayISO() });
    const choices = parsed.map((it) => {
      const { choice, pid, section } = dumpTarget(it);
      const c = choice.project === "auto" ? (section != null ? { section_id: section } : {}) : { project_id: pid, section_id: section };
      if (choice.label !== "auto") c.label = choice.label;
      return c;
    });
    const { items } = await api("POST", "capture", { text, choices, project_id: here, default_due: todayISO() });
    $("#dump-text").value = "";
    dumpChoices.clear();
    await previewDump();
    await load();
    const where = {};
    for (const it of items) {
      const sec = it.section_id != null ? sectionById(it.section_id) : null;
      const k = (it.project_name || "Inbox") + (sec ? ` › ${sec.name}` : "");
      where[k] = (where[k] || 0) + 1;
    }
    toast(`Added ${items.length} task${items.length === 1 ? "" : "s"} → ` + Object.entries(where).map(([k, n]) => `${k} (${n})`).join(", "));
  } catch (err) { fail(err); }
}

$("#dump-text").addEventListener("input", () => { dumpAI = null; clearTimeout(dumpTimer); dumpTimer = setTimeout(previewDump, 200); });
$("#dump-text").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitDump(); } });
$("#dump-add").addEventListener("click", submitDump);
$("#dump-ai").addEventListener("click", readDumpWithClaude);

$("#show-keys").addEventListener("click", () => $("#keys-dialog").showModal());
$("#search").addEventListener("input", (e) => { state.query = e.target.value; renderList(); });
$("#menu").addEventListener("click", () => $("#sidebar").classList.toggle("show"));
$("#new-project").addEventListener("click", () => openProjectDialog(null));

/* ---------- project dialog ---------- */
const dlg = $("#project-dialog");
let editing = null;      // project being edited, or null for new
let pickedColor = COLORS[0];
let deleteArmed = false;

function renderSwatches() {
  $("#pd-colors").replaceChildren(...COLORS.map((c) => h("button", {
    type: "button", class: "swatch", role: "radio", style: `background:${c}`,
    "aria-label": c, "aria-checked": String(c === pickedColor),
    onclick: () => { pickedColor = c; renderSwatches(); },
  })));
}

function openProjectDialog(p, parentId = null) {
  editing = p;
  $("#pd-keywords").value = p ? p.keywords || "" : "";
  const sel = $("#pd-parent");
  sel.replaceChildren(h("option", { value: "" }, "Top level"), ...projectOptions(p?.id));
  sel.value = String((p ? p.parent_id : parentId) ?? "");
  deleteArmed = false;
  pickedColor = p ? p.color : COLORS[state.projects.length % COLORS.length];
  $("#pd-title").textContent = p ? "Edit project" : "New project";
  $("#pd-name").value = p ? p.name : "";
  $("#pd-desc").value = p ? p.description : "";
  $("#pd-save").textContent = p ? "Save" : "Create project";
  const del = $("#pd-delete");
  del.hidden = !p;
  del.textContent = "Delete project";
  del.classList.remove("solid");
  $("#pd-confirm").hidden = true;
  renderSwatches();
  dlg.showModal();
  $("#pd-name").focus();
}

$("#pd-cancel").addEventListener("click", () => dlg.close());

$("#project-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = { name: $("#pd-name").value, description: $("#pd-desc").value, color: pickedColor, keywords: $("#pd-keywords").value, parent_id: $("#pd-parent").value || null };
  try {
    const saved = editing
      ? await api("PATCH", `projects/${editing.id}`, body)
      : await api("POST", "projects", body);
    dlg.close();
    await refreshProjects();
    if (!editing) state.view = "p" + saved.id;
    render();
    if (!editing) $("#new-title").focus();
  } catch (err) { fail(err); }
});

$("#pd-delete").addEventListener("click", async () => {
  const p = editing;
  const n = state.todos.filter((t) => t.project_id === p.id).length;
  const subs = subProjectsOf(p.id).length;
  if (!deleteArmed) {
    deleteArmed = true;
    $("#pd-delete").textContent = "Yes, delete it";
    $("#pd-delete").classList.add("solid");
    $("#pd-confirm").textContent = n
      ? `This permanently deletes “${p.name}” and its ${n} task${n === 1 ? "" : "s"}. Click again to confirm.`
      : `This permanently deletes “${p.name}”. Click again to confirm.`;
    if (subs) $("#pd-confirm").textContent += ` Its ${subs} sub-project${subs === 1 ? "" : "s"} move up a level and keep their tasks.`;
    $("#pd-confirm").hidden = false;
    return;
  }
  try {
    await api("DELETE", `projects/${p.id}`);
    dlg.close();
    if (state.view === "p" + p.id) state.view = "all";
    await load();
    toast(`Deleted project “${p.name}”`);
  } catch (err) { fail(err); }
});

/* ---------- drag to relabel ----------
   Pointer events rather than native HTML5 drag-and-drop, so it also works on
   touch screens. A mouse drags from anywhere on the row; touch drags from the
   grip, so swiping the list still scrolls it. */
let drag = null;
let dragEndedAt = 0;
const dragJustEnded = () => Date.now() - dragEndedAt < 50;
const DROP_NAMES = { north_star: "North Star", urgent: "Urgent", none: "Unlabeled" };

function pressTodo(e, t) {
  if (e.button !== 0 || state.openId === t.id || e.target.closest(".check")) return;
  const viaGrip = !!e.target.closest(".grip");
  if (e.pointerType !== "mouse" && !viaGrip) return;
  drag = { t, row: e.currentTarget.parentElement, x0: e.clientX, y0: e.clientY, active: false, over: null };
  if (viaGrip) e.preventDefault();
}

function startDrag(e) {
  const rect = drag.row.getBoundingClientRect();
  // A compact ghost held near its left edge, so it doesn't hide the drop targets.
  drag.dx = Math.min(e.clientX - rect.left, 24);
  drag.dy = Math.min(e.clientY - rect.top, 20);
  drag.ghost = drag.row.cloneNode(true);
  drag.ghost.classList.add("drag-ghost");
  drag.ghost.style.width = Math.min(rect.width, 320) + "px";
  document.body.append(drag.ghost);
  drag.row.classList.add("dragging");
  document.body.classList.add("is-dragging");
  drag.active = true;
}

function endDrag() {
  if (!drag) return;
  if (drag.active) {
    drag.ghost.remove();
    drag.row.classList.remove("dragging");
    drag.over?.classList.remove("drop-over");
    document.body.classList.remove("is-dragging");
    dragEndedAt = Date.now();
  }
  drag = null;
}

document.addEventListener("pointermove", (e) => {
  if (pdrag) return moveProjectDrag(e);
  if (!drag) return;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 6) return;
    startDrag(e);
  }
  drag.ghost.style.transform = `translate(${e.clientX - drag.dx}px, ${e.clientY - drag.dy}px) rotate(1.5deg)`;
  const over = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-drop]") || null;
  if (over !== drag.over) {
    drag.over?.classList.remove("drop-over");
    over?.classList.add("drop-over");
    drag.over = over;
  }
});

document.addEventListener("pointerup", () => {
  if (pdrag) return dropProject();
  if (!drag) return;
  const { t, over, active } = drag;
  endDrag();
  if (!active || !over) return;
  // data-drop is a label, "keep" to leave the label, or "into" a North Star (data-parent).
  // data-section, when present, is a subsection.
  const fields = {};
  const where = [];
  const before = { label: t.label, project_id: t.project_id, section_id: t.section_id, parent_id: t.parent_id, done: !!t.done };
  if (over.dataset.drop === "project") {
    const pid = Number(over.dataset.project);
    if (pid !== t.project_id) fields.project_id = pid;
    if (t.parent_id != null) fields.parent_id = null;
    if (t.done) fields.done = false;
    if (!Object.keys(fields).length) return;
    replaceTodo({ ...t, ...fields, done: 0, completed_at: null });
    render();
    patchTodo(t.id, fields);
    return toast(`Moved to ${projectById(pid)?.name}`, { label: "Undo", run: () => patchTodo(t.id, before) });
  }
  if (over.dataset.drop === "into") {
    const pid = Number(over.dataset.parent);
    if (pid === t.id) return;
    if (isStar(t)) return toast("A North Star can't go inside another North Star");
    if (t.parent_id !== pid) fields.parent_id = pid;
    if (t.label === "north_star") fields.label = null;
    if (t.done) fields.done = false;
    if (!Object.keys(fields).length) return;
    replaceTodo({ ...t, ...fields, done: 0, completed_at: null });
    render();
    patchTodo(t.id, fields);
    return toast(`Moved into ★ ${todoById(pid)?.title}`, { label: "Undo", run: () => patchTodo(t.id, before) });
  }
  // Dropping a task from inside a North Star anywhere else takes it out, unless the target
  // is a lane on that North Star's own page.
  if ("parent" in over.dataset) {
    if (Number(over.dataset.parent) !== t.parent_id) fields.parent_id = Number(over.dataset.parent);
  } else if (t.parent_id != null) {
    fields.parent_id = null;
    where.push("out of ★ " + (todoById(t.parent_id)?.title || "North Star"));
  }
  if (over.dataset.drop !== "keep") {
    const label = over.dataset.drop === "none" ? null : over.dataset.drop;
    if (label !== (t.label || null)) fields.label = label;
    if (!("parent" in over.dataset) || fields.label !== undefined) where.push(DROP_NAMES[over.dataset.drop]);
  }
  if ("section" in over.dataset) {
    const sid = over.dataset.section === "none" ? null : Number(over.dataset.section);
    if (sid !== t.section_id) fields.section_id = sid;
    where.unshift(sid == null ? "No subsection" : sectionById(sid)?.name);
  }
  // Dropping a finished task into an active section brings it back.
  if (t.done) fields.done = false;
  if (!Object.keys(fields).length) return;
  replaceTodo({ ...t, ...fields, done: 0, completed_at: null });
  render();
  patchTodo(t.id, fields);
  toast(`Moved to ${where.join(" · ")}`, { label: "Undo", run: () => patchTodo(t.id, before) });
});

document.addEventListener("pointercancel", () => { endDrag(); endProjectDrag(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { endDrag(); endProjectDrag(); } });

/* ---------- drag projects into projects ----------
   Dragging project A onto project B puts A inside B; dropping it on the
   “Projects” heading takes it back to the top level. Same pointer approach as
   tasks: a mouse drags from anywhere on the item, touch from its grip. */
let pdrag = null;

function pressProject(e, p, el) {
  if (e.button !== 0 || e.target.closest(".p-fold")) return;
  const viaGrip = !!e.target.closest(".grip");
  if (e.pointerType !== "mouse" && !viaGrip) return;
  pdrag = { p, el, x0: e.clientX, y0: e.clientY, active: false, over: null };
  if (viaGrip) e.preventDefault();
}

function moveProjectDrag(e) {
  if (!pdrag.active) {
    if (Math.hypot(e.clientX - pdrag.x0, e.clientY - pdrag.y0) < 6) return;
    pdrag.ghost = pdrag.el.cloneNode(true);
    pdrag.ghost.classList.add("drag-ghost");
    pdrag.ghost.style.width = pdrag.el.getBoundingClientRect().width + "px";
    pdrag.ghost.style.paddingLeft = "10px";
    document.body.append(pdrag.ghost);
    pdrag.el.classList.add("dragging");
    document.body.classList.add("is-dragging", "is-dragging-project");
    pdrag.active = true;
  }
  pdrag.ghost.style.transform = `translate(${e.clientX - 20}px, ${e.clientY - 16}px) rotate(1.5deg)`;
  let over = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-pdrop], [data-drop='project']") || null;
  // Can't drop a project into itself or anything inside it.
  if (over?.dataset.project) {
    const target = projectById(Number(over.dataset.project));
    if (!target || target.id === pdrag.p.id || ancestorsOf(target).some((a) => a.id === pdrag.p.id)) over = null;
  }
  if (over !== pdrag.over) {
    pdrag.over?.classList.remove("drop-over");
    over?.classList.add("drop-over");
    pdrag.over = over;
  }
}

function endProjectDrag() {
  if (!pdrag) return;
  if (pdrag.active) {
    pdrag.ghost.remove();
    pdrag.el.classList.remove("dragging");
    pdrag.over?.classList.remove("drop-over");
    document.body.classList.remove("is-dragging", "is-dragging-project");
    dragEndedAt = Date.now();
  }
  pdrag = null;
}

async function dropProject() {
  const { p, over, active } = pdrag;
  endProjectDrag();
  if (!active || !over) return;
  const parentId = over.dataset.pdrop === "root" ? null : Number(over.dataset.project);
  if ((p.parent_id ?? null) === parentId) return;
  const before = p.parent_id ?? null;
  const move = async (to) => {
    try {
      await api("PATCH", `projects/${p.id}`, { parent_id: to });
      if (to != null) state.pCollapsed.delete(to), saveCollapsed();
      await refreshProjects();
      render();
    } catch (err) { fail(err); }
  };
  await move(parentId);
  toast(parentId == null ? `Moved “${p.name}” to the top level` : `Moved “${p.name}” into ${projectById(parentId)?.name}`,
    { label: "Undo", run: () => move(before) });
}

/* ---------- keyboard ---------- */
document.addEventListener("keydown", (e) => {
  const typing = e.target.closest("input, textarea, select, dialog");
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (state.view === "plan" && planKey(e)) return;
  if (e.key === "n") { e.preventDefault(); $("#new-title").focus(); }
  else if (e.key === "/") { e.preventDefault(); $("#search").focus(); }
  else if (e.key === "d") { e.preventDefault(); location.href = siteUrl(3030); }
  else if (e.key === "?") { e.preventDefault(); $("#keys-dialog").showModal(); }
  else if (e.key === "Escape" && state.openId != null) closeEditor();
});

/* Day Log (port 3030) and the to-do list (port 1242) are one click apart. The proxy exposes
   each port as <host>-<port>.another.ac; locally it's just the port. */
function siteUrl(port) {
  const { hostname, protocol } = location;
  // <machine>-<port>.another.ac, or a named address like <machine>-daily.another.ac.
  const m = hostname.match(/^(.*)-([^.-]+)\.(.*another\.ac)$/);
  if (m) return `${protocol}//${m[1]}-${port}.${m[3]}`;
  return `${protocol}//${hostname}:${port}`;
}
for (const a of document.querySelectorAll(".js-daily")) a.href = siteUrl(3030);
for (const a of document.querySelectorAll(".js-todo")) a.href = siteUrl(1242);

/* ---------- boot ---------- */
const initial = location.hash.slice(1);
if (VIEW_RE.test(initial)) state.view = initial;
$("#new-due").value = todayISO();  // new tasks are due today unless you pick otherwise
$("#new-repeat").replaceWith(repeatSelect(null, () => {}, { id: "new-repeat" }));
load().catch(fail);
// Claude helpers show only when the server has an API key (checked on each page load).
api("GET", "ai").then((r) => { state.ai = !!r.enabled; if (state.ai) { renderDumpPreview(); renderList(); } }).catch(() => {});

window.addEventListener("hashchange", () => {
  const v = location.hash.slice(1) || "all";
  if (v !== state.view && VIEW_RE.test(v)) go(v);
});
