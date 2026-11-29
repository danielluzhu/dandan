# danabouts

Where I was on any given day, on port **4040** — built from my Flighty flights.

- **Upload Flighty CSV** (or drop the file anywhere on the page). Export it from Flighty's
  settings. Upload a fresh export whenever you like: flights already here are updated, not
  doubled (they're matched on Flighty's flight ID), and a flight you added by hand is replaced by
  Flighty's copy of it (same day and airports). Only what places you is kept — date, airline,
  flight number, airports, times, canceled/diverted. Confirmation codes, seats, tail numbers and
  notes in the export are ignored.
- **Each day is where you went to sleep**: the destination of the last flight that landed by then
  (a diverted flight counts where it actually landed; canceled ones don't count). A flight that
  lands after midnight puts you there the next day. Before your first flight lands you're where it
  left from.
- **Today** card: where you are, since when, and your next flight.
- **Where was I on …**: pick any date. Clicking a square in the year calendar picks it too.
- **Ask** (with Claude): “how many days was I in Europe in 2025?”, “when was I last in Tokyo?”.
  Claude gets a compact summary — each stretch in one place, days per country and city per year,
  and your flights — not the raw day rows, and answers in a sentence or two. Only shows once
  `ANTHROPIC_API_KEY` is in `/workspace/.env`; nothing is sent until you click **Ask Claude**.
- **Year**: a square per day, colored by city (outlined on days you flew), with days per country
  and per city — e.g. for counting days abroad.
- **Timeline**: every stretch in one place, newest first, with the flights between them.
- **+ Add a trip or flight**: places you got to without flying (a drive, a train) — a city, or just
  an airport code like `LAX` — for a date range, or with no end date until your next flight; and
  flights Flighty doesn't have. Hover to ✕ remove anything (a removed Flighty flight comes back if
  you upload a file that has it).
- **Paste an itinerary** (with Claude, in the same form): paste a booking confirmation and Claude
  picks out each flight leg — date, airports, flight number, overnight arrival. You get a list to
  tick (unknown airports can't be ticked; flights already here start unticked) before anything is
  added. Only shows once `ANTHROPIC_API_KEY` is in `/workspace/.env`.

```bash
bun run start       # http://localhost:4040
bun run airports    # refresh airports.json from OurAirports (public domain)
```

Data lives in `../data/danabouts.db` (SQLite, gitignored). The `days` table is the day-by-day
record — rebuilt from `flights` and `stays` whenever they change — so it's easy to query directly:

```bash
sqlite3 ../data/danabouts.db "SELECT date, city, country FROM days WHERE date LIKE '2026-%'"
```

`deploy/dz-danabouts.service` (in the repo root) keeps it running:

```bash
sudo cp ../deploy/dz-danabouts.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now dz-danabouts
```

## API

| Method | Path | |
|---|---|---|
| GET | `/api/state?today=` | `{flights, stays, days}` |
| GET | `/api/where?date=` | that day: `{date, city, country, code, kind, flights}` (`city: null` if no record) |
| GET | `/api/ai` | `{enabled}` — whether the Claude features show |
| POST | `/api/ask?today=` | `{question}` → `{answer}` (503 while there's no API key) |
| POST | `/api/itinerary?today=` | `{text}` → `{flights: [{date, from, to, flight, arr_date, from_city, to_city, ok, exists}]}` — read only, adds nothing |
| POST | `/api/import` | the Flighty CSV as the body → `{added, updated, skipped}` |
| POST | `/api/flights` | `{date, from, to, flight?, arr_date?}` (IATA codes) |
| DELETE | `/api/flights/:id` | |
| POST | `/api/stays` | `{city, country?, start_date, end_date?}`; `city` can be an airport code |
| DELETE | `/api/stays/:id` | |
