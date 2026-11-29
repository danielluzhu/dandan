/* Sibling sites live on neighbouring ports, which the proxy exposes as
   <host>-<port>.another.ac. Rewrite the placeholder localhost links so they
   work whether you're on the VM or coming in through the proxy. */
function siteUrl(port) {
  const { hostname, protocol } = location;
  const m = hostname.match(/^(.*)-(\d+)\.(.+)$/);
  if (m) return `${protocol}//${m[1]}-${port}.${m[3]}`;
  return `${protocol}//${hostname}:${port}`;
}

for (const a of document.querySelectorAll('a[href^="http://localhost:3000"], .js-events')) {
  a.href = siteUrl(3000);
}
for (const a of document.querySelectorAll('a[href^="http://localhost:3001"], .js-invest')) {
  a.href = siteUrl(3001);
}

/* Hosting numbers and recent events, read live from the events database. */
const esc = (s) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* The stored thumbnail is a 112px square — far too small for a ~320px-wide 3:2 card,
   so it rendered blurry on phones. Partiful's imgix URLs resize on request; ask for
   600×400 (2× the card) and fall back to the thumbnail for anything else. */
function cardImage(e) {
  try {
    const u = new URL(e.image_url);
    if (u.hostname.endsWith(".imgix.net")) {
      u.searchParams.set("w", "600");
      u.searchParams.set("h", "400");
      u.searchParams.set("fit", "crop");
      return u.toString();
    }
  } catch {}
  return e.image_thumb || e.image_url;
}

async function loadHosting() {
  const tally = document.getElementById("tally");
  const kinds = document.getElementById("kinds");
  const events = document.getElementById("events");

  let data;
  try {
    const res = await fetch("/api/hosting");
    data = await res.json();
  } catch {
    data = null;
  }

  if (!data?.stats) {
    document.getElementById("hosting")?.setAttribute("hidden", "");
    return;
  }

  const { events: n, rsvps, byCat } = data.stats;
  const cells = [
    [n, "gatherings"],
    [rsvps, "people through the door"],
    [byCat.length, "kinds of trouble"],
  ];
  tally.innerHTML = cells.map(([v, l]) => `<li><b>${esc(v)}</b><span>${esc(l)}</span></li>`).join("");

  kinds.innerHTML = byCat
    .map((c) => `<span class="kind"><b>${esc(c.n)}</b> ${esc(c.label)}</span>`)
    .join("");

  if (!data.recent.length) {
    events.innerHTML = "";
    return;
  }

  events.innerHTML = data.recent
    .map((e) => {
      const img = cardImage(e);
      const meta = e.going_count ? `${e.going_count} went` : "";
      return `<article class="ev">
        <img src="${esc(img)}" alt="" loading="lazy" decoding="async" width="600" height="400">
        <div class="ev-body">
          <p class="ev-cat">${esc(e.label)}</p>
          <h4 class="ev-title">${esc(e.title || "Untitled")}</h4>
          <p class="ev-meta">${esc(meta)}</p>
        </div>
      </article>`;
    })
    .join("");
}

loadHosting();
