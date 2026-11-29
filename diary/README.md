# Day Log

**Day Log** is the diary, on port **3030** (it lives in `diary/`) — one page per day: a **summary** of the day with any number
of **notes** inside it, each stamped with the time it was written (“+ New note”, or Alt+N).
It saves as you type, and anything written as a to-do lands on the to-do list (`../todo`,
port 1242), sorted into the right project the same way the to-do list's free-form notes are.

These lines become to-dos:

```
- [ ] call mom            [ ] call mom            todo: print poster #print
Need to clean the toilet tomorrow, but not tonight.   → “clean the toilet”, due tomorrow, domestic
Remember to / have to / gotta / don't forget to …
```

- Two to-dos in one sentence become two: “I need to call mom and I have to email Bob” makes
  *call mom* and *email Bob* (“buy salt and pepper” stays one). Numbered checkboxes
  (`1. [ ] book dentist`) count like `- [ ]` ones.
- **“Then” sets the order**: “need to buy paint, then paint the fence”, “Need to book flights.
  Then I have to pack.”, or a `- [ ] then …` line under another makes the second to-do wait
  on the to-do list for the first (*Do after*): it stays out of your lists and the due panel
  until the first is done.
- A to-do is made once its line is finished (Enter, leaving the box, or leaving the day), so a
  half-typed line never reaches the list.
- Each day remembers which to-do each line made: saving again never duplicates, editing the
  line renames its to-do, and ticking it (`- [x]`) completes it. Deleting the line leaves the
  to-do alone, and a to-do deleted on the to-do list stays deleted even if its line is edited.
- The side panel shows the day's to-dos (tick them off there too), everything due today or
  overdue on the to-do list, and **Done this day**: every to-do completed that day, wherever it
  was ticked off (Day Log, the to-do list, Plan today), by your time zone. ☑ *To-do list* in
  the sidebar opens it. The panels keep in step with the to-do list: they refresh when you
  come back to the tab and every 30 seconds while it's open.
- **Long notes fold**: a note over 10 lines shows its first 5 — *Show more ▾* (or clicking into
  it) opens it, *Show less ▴* folds it again. Notes you open stay open as you move around.
- **Version history** (🕘 History, Alt+H, or *History* on a note), like a Google Doc's: every
  stretch of editing on a note or the summary is a version — edits within 10 minutes of each
  other fold into one — shown as what changed (added words green, removed red). Filter to one
  note, and restore any version. Deleting a note keeps it in history, so it can be restored.
- Notes show when they were written and when they were last edited.
- Each note falls into one of the to-do list's **projects**. It's worked out from the note's
  words and the projects' keywords (✨) until you pick one under the note. To-dos in a note whose
  own words don't place them land in the note's project. The sidebar can narrow entries to one
  project; keywords are edited on the to-do list (*Edit project*).
- The Day Log ⇄ To-do switch at the top of the sidebar (or Alt+D) goes to the to-do list in the
  same tab.
- **Journals**: every note is in one. Day-to-day notes go in the **📖 Daily journal** (sidebar, or
  Alt+J): every day on one running page, like a single long file — oldest at the top, today at
  the bottom with a blank note ready to write in. Notes are edited right there (autosave,
  to-dos, projects, History and Delete all work); each day's summary shows above its notes and
  its heading opens the day. The sidebar's entries jump to that day, the project chips narrow
  the page to one project, and “Load earlier days” goes back further than the last 30 days.
- **Special journals** (＋ next to *Journals*): your own running pages — Dreams, Gratitude, a
  trip — each with a name and colour. Writing on a journal's page puts the note in that journal;
  any note can be moved with the 📖/📓 picker on it (shown once you have a special journal).
  The day view still shows every note written that day, whichever journal it's in. Rename or
  delete a journal under its title; deleting moves its notes back to the Daily journal.
- **✨ Draft from notes** (next to *The day*, once AI is on): Claude reads the day's notes and
  drafts its summary — a sentence or two in your voice. The draft shows under the summary for
  you to edit; *Use as the summary* puts it in (the old summary stays in History), *Try again*
  or *Discard* otherwise. Nothing is saved, or sent to Claude, without a click.
- **✨ Reflect** (sidebar, once AI is on): pick a stretch — past 7 or 30 days, this or last
  month, or any dates — and optionally one journal; Claude reads those days' notes and summaries
  and writes a short reflection back to you: what the stretch was about, what stood out, how
  you seemed, and threads worth coming back to. *Copy* it, or *Add to today as a note*. Very long
  stretches are trimmed to fit (~150k characters; the longest notes keep their start).
- Alt+← / Alt+→ move between days, Alt+T goes to today. ⌨ Shortcuts in the sidebar (or
  Alt+/, or `?` outside a note) lists every shortcut.

```bash
bun run start    # http://localhost:3030
```

**AI** uses Claude through `../lib/claude.js`: add `ANTHROPIC_API_KEY=…` to `/workspace/.env`
and reload the page — the ✨ buttons stay hidden without it. Diary text only goes to the API when
you click one.

Entries live in `../data/diary.db` (SQLite, gitignored). `TODO_URL` points at the to-do app
(default `http://localhost:1242`). `deploy/dz-diary.service` keeps it running:

```bash
sudo cp deploy/dz-diary.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now dz-diary
```

## API

| Method | Path | |
|---|---|---|
| GET | `/api/entries` | days with writing, newest first, with a snippet |
| GET | `/api/journal?days=30&before=YYYY-MM-DD&journal=ID` | `{days, more}`: a journal's days, oldest first, each like `/api/entries/:date` (no `journal` = the Daily journal) |
| GET, POST | `/api/journals` | special journals (with `note_count`) / create `{name, color?}` |
| PATCH, DELETE | `/api/journals/:id` | `{name?, color?}`; DELETE moves its notes to the Daily journal |
| GET, PUT | `/api/entries/:date` | the day: `{summary, notes: [...]}`; PUT `{summary, extract?, link?}` saves the summary; `extract` turns finished to-do lines into to-dos |
| POST | `/api/entries/:date/notes` | new note `{body, journal_id?, extract?, link?}`, stamped now (no `journal_id` = the Daily journal) |
| PUT, DELETE | `/api/notes/:id` | save `{body, extract?, link?}`; DELETE keeps it in history |
| PATCH | `/api/notes/:id` | `{project_id}` or `{auto: true}` sets its project; `{journal_id}` moves it to a journal (null = Daily journal) |
| GET | `/api/entries/:date/history` | `{revisions, notes}`: versions, newest first (the page diffs each against the previous version of the same note or summary) |
| POST | `/api/revisions/:id/restore` | put a note or the summary back as that version had it |
| GET | `/api/entries/:date/todos` | the day's to-dos, live from the to-do list |
| PATCH | `/api/todos/:id` | `{done}` — passed through to the to-do list |
| GET | `/api/due?today=YYYY-MM-DD` | open to-dos due today or earlier |
| GET | `/api/ai` | `{enabled}`: whether Claude is set up |
| POST | `/api/entries/:date/ai-summary` | `{tz?}` → `{draft}`: a summary drafted from the day's notes (not saved) |
| POST | `/api/ai/reflect` | `{from, to, journal?, tz?}` → `{reflection, days, notes}` (`journal`: "daily" or an id; none = all) |
