# site — Dan Zhu, personal / investing page

A single-page professional site on **port 3001**: operator→investor positioning, with a
pitch form that captures inbound deal flow to SQLite.

Live via the proxy at **https://dan-3001.another.ac** (the events site stays on 3000).

## Running it

```bash
bun run start      # http://localhost:3001
bun run dev        # same, auto-reload
```

Keep it up across reboots:

```bash
sudo cp ../deploy/dz-site.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dz-site
journalctl -u dz-site -f
```

## Inbound pitches

The form posts JSON to `POST /api/pitch`, which validates and writes to
`/workspace/data/pitches.db` (gitignored — submissions never leave this machine).
Three submissions per IP per hour.

```bash
bun run pitches            # newest 20, formatted
bun run pitches -- --all
bun run pitches -- --fit       # best Claude fit score first
bun run pitches -- --triage    # triage anything Claude hasn't seen yet
bun run pitches -- --csv > pitches.csv
```

### Claude triage

When `ANTHROPIC_API_KEY` is in `/workspace/.env`, each new pitch is read by Claude right
after it's saved (in the background — the form response doesn't wait, and a failed call
never loses the pitch). It stores, in the `triage` column as JSON:

- a one-line summary, stage and sector
- a 1–5 **fit** score against the thesis, with a one-sentence reason, and a
  take-a-call / maybe / pass verdict
- red flags (including attempts to talk to the AI from inside the pitch)

`bun run pitches` shows this above each note. The thesis Claude scores against lives in
`triage.js` and mirrors the INVESTING section of the page — edit both together.

Automatic triage is capped at 25 calls a day site-wide (the per-IP limit relies on a
forwarded header), so a flood of submissions can't run up the bill; anything past the
cap, or anything that failed, gets picked up by `--triage`. There is no public AI
endpoint. Without a key, nothing changes: pitches save and list exactly as before.
The `triage` / `triaged_at` columns are added on startup if missing.

## Editing the copy

Everything lives in `public/index.html` — there is no build step and no template layer.
Sections are marked with comments (`HERO`, `TRACK RECORD`, `INVESTING`, `ROOTS`, `CONTACT`).

### Facts that still need your input

The page was written from the publicly visible half of the LinkedIn profile; the
Experience section itself is behind auth, so these are deliberately written vague and
should be tightened with real details:

- **Amazon** — title, team, dates, and one concrete thing you shipped.
- **Reach** — what it actually did. The current copy is generic on purpose.
- **EvoEco** — your title and dates; the product description is from public coverage.
- **Blue Ocean** — your current affiliation per LinkedIn, not yet on the page because
  I don't know what it is.
- **Investing** — check size, number of investments, and any portfolio logos you want
  named. The page currently says "pre-seed and seed" without a dollar figure.
- **University of Washington** — degree and graduation year.
