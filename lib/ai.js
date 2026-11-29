/**
 * Where Claude helps: always behind the admin password, and off
 * until ANTHROPIC_API_KEY is in /workspace/.env (see lib/claude.js).
 *
 * Nothing about any one person goes to the API: the invite draft sees only the
 * event, never anyone on the list.
 */
import { ask } from "./claude.js";
import { categoryBySlug } from "./db.js";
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
