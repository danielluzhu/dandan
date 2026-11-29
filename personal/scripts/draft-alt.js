// Draft alt text for the feed photos with Claude — an admin-time helper, never a public
// endpoint, so it costs nothing unless you run it and nothing is published without you.
//
//   bun run alt                 # show current vs suggested alt text for every feed photo
//   bun run alt dock pool       # only these photos
//   bun run alt --write         # also write the suggestions into public/index.html
//
// Needs ANTHROPIC_API_KEY in /workspace/.env; without it the script says so and exits.

import { aiEnabled, ask } from "../../lib/claude.js";

const INDEX = new URL("../public/index.html", import.meta.url).pathname;
const FEED = new URL("../public/img/feed/", import.meta.url).pathname;

const args = process.argv.slice(2);
const write = args.includes("--write");
const only = new Set(args.filter((a) => !a.startsWith("--")).map((a) => a.replace(/\.jpg$/, "")));

if (!aiEnabled()) {
  console.log("AI is off — add ANTHROPIC_API_KEY to /workspace/.env to draft alt text.");
  process.exit(0);
}

let html = await Bun.file(INDEX).text();
const imgs = [...html.matchAll(/<img src="\/img\/feed\/([\w-]+)\.jpg" alt="([^"]*)"/g)]
  .map(([tag, name, alt]) => ({ tag, name, alt }))
  .filter((i) => !only.size || only.has(i.name));

if (!imgs.length) {
  console.log("No matching feed photos in public/index.html.");
  process.exit(0);
}

const SYSTEM = `You write alt text for photos on Dan Zhu's personal website (he/him, San Francisco).
Rules:
- Describe what is actually visible, in one plain sentence fragment, under 110 characters.
- The person in the photos is usually Dan; call him "Dan" only if the current alt text implies it's him.
- Only name other people, places or events if the current alt text already names them — never guess identities.
- Don't start with "Image of" or "Photo of". No emoji, no hashtags, no quotation marks.
- Keep the warm, understated voice of the current alt text; if it is already accurate and specific, keep it close.`;

const SCHEMA = {
  type: "object",
  properties: { alt: { type: "string" } },
  required: ["alt"],
  additionalProperties: false,
};

const clean = (s) => s.replace(/["<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 140);

for (const img of imgs) {
  const data = Buffer.from(await Bun.file(`${FEED}${img.name}.jpg`).arrayBuffer()).toString("base64");
  try {
    const { alt } = await ask({
      system: SYSTEM,
      schema: SCHEMA,
      maxTokens: 400,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data } },
            { type: "text", text: `Current alt text: "${img.alt || "(none)"}"\nWrite the alt text.` },
          ],
        },
      ],
    });
    const next = clean(alt);
    console.log(`${img.name}\n  now:     ${img.alt}\n  draft:   ${next}\n`);
    if (write && next) html = html.replace(img.tag, img.tag.replace(`alt="${img.alt}"`, `alt="${next}"`));
  } catch (err) {
    console.log(`${img.name}: ${err.message}\n`);
  }
}

if (write) {
  await Bun.write(INDEX, html);
  console.log("Wrote public/index.html — review with `git diff personal/public/index.html`.");
}
