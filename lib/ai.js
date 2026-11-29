/**
 * Where Claude helps: always behind the admin password, and off
 * until ANTHROPIC_API_KEY is in /workspace/.env (see lib/claude.js).
 *
 * Nothing about any one person goes to the API: the invite draft sees only the
 * event, and the ideas see the archive plus how many people asked for each
 * series — counts, never names, handles or numbers.
 */
import { ask } from "./claude.js";
import { CATEGORIES, categoryBySlug, pastEvents, upcomingEvents, undatedEvents, allSignups } from "./db.js";
import { fmtLong } from "./render.js";

const VOICE = `You write for one person who hosts small events in San Francisco for friends and
friends-of-friends: mahjong nights, hikes, film nights, cabin trips, dinners, drink tastings,
"Homeless" weekends (whole weekends with no fixed address) and parties. Their voice is warm,
plain and a little dry — short sentences, no hype, no marketing words, at most one emoji.`;

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n)}…` : s || "");

/**
 * An invite message for /list/invite, ready to paste into a group DM or a text.
 * The RSVP link and date are passed through verbatim and checked afterwards,
 * because a message with a mangled link is worse than the plain template.
 */
export async function draftInvite(event, { tone = "" } = {}) {
  const cat = categoryBySlug[event.category];
  const when = event.start_date ? fmtLong(event.start_date, event.timezone) : "date to be confirmed";
  const facts = [
    `Event: ${event.title}`,
    `Series: ${cat ? cat.label : event.category}`,
    `When: ${when}`,
    event.location ? `Where: ${event.location}` : null,
    event.url ? `RSVP link: ${event.url}` : "No RSVP link yet — ask people to reply if they're in.",
    event.going_count ? `Already going: ${event.going_count}` : null,
    event.description ? `Description from the invite:\n${clip(event.description, 1500)}` : null,
  ].filter(Boolean).join("\n");

  const text = await ask({
    system: `${VOICE}\n\nWrite the message they will send to people who asked to hear about this kind of
event. 40–90 words. Mention what it is, when, and where in passing. If there is an RSVP link, end with it
on its own line, copied exactly. No greeting by name (it goes to a group), no sign-off, no subject line,
no quotation marks around the message. Reply with the message only.`,
    prompt: `${facts}${tone ? `\n\nNote from the host about tone or details: ${clip(tone, 300)}` : ""}`,
  });

  // Never hand back a draft that lost the link on the way through.
  return event.url && !text.includes(event.url) ? `${text}\n\nRSVP: ${event.url}` : text;
}

const IDEAS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ideas"],
  properties: {
    ideas: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "title", "pitch", "why"],
        properties: {
          category: { type: "string", enum: CATEGORIES.map((c) => c.slug) },
          title: { type: "string" },
          pitch: { type: "string" },
          why: { type: "string" },
        },
      },
    },
  },
};

/**
 * "What should I host next?" for /admin: reads the archive, what is already
 * planned, and how many people on the list asked for each series.
 */
export async function suggestEvents() {
  const month = (iso, tz) =>
    new Intl.DateTimeFormat("en-US", { timeZone: tz || "America/Los_Angeles", month: "short", year: "numeric" }).format(new Date(iso));

  const past = pastEvents().slice(0, 60).map((e) =>
    `- ${month(e.start_date, e.timezone)} · ${categoryBySlug[e.category]?.label || e.category} · ${e.title}${e.going_count ? ` · ${e.going_count} going` : ""}`);
  const planned = [...upcomingEvents(), ...undatedEvents()].map((e) =>
    `- ${e.start_date ? fmtLong(e.start_date, e.timezone) : "undated"} · ${categoryBySlug[e.category]?.label || e.category} · ${e.title}`);

  // Aggregates only: how many asked for each series, never who.
  const signups = allSignups();
  const demand = CATEGORIES.map((c) =>
    `- ${c.label} (${c.slug}): ${signups.filter((s) => s.categories.split(",").includes(c.slug)).length} want invites`);

  const today = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", dateStyle: "long" }).format(new Date());

  const result = await ask({
    system: `${VOICE}\n\nSuggest what they should host next. Ground every idea in the data: series with many
people waiting but few recent events, formats that drew a crowd, the season in the Bay Area right now, and
gaps in what is already planned. Concrete titles, like the ones in the archive. pitch: one or two sentences
in their voice, as it might appear on the invite. why: one sentence citing the numbers or pattern behind it.`,
    prompt: `Today is ${today}. ${signups.length} people are on the invite list.

How many want each series:
${demand.join("\n")}

Already planned:
${planned.join("\n") || "- nothing yet"}

Past events, newest first:
${past.join("\n") || "- none yet"}

Give 4 ideas, no two in the same series unless the numbers clearly call for it.`,
    schema: IDEAS_SCHEMA,
    effort: "medium",
  });

  return result.ideas.filter((i) => categoryBySlug[i.category]).slice(0, 6);
}
