// Rebuilds airports.json — IATA code → [airport, city, country, lat, lon] — from OurAirports'
// public-domain data. Run it by hand now and then: bun run build-airports.js
const BASE = "https://davidmegginson.github.io/ourairports-data/";

function parseCSV(text) {
  const rows = []; let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const table = async (name) => {
  const [head, ...rows] = parseCSV(await (await fetch(BASE + name)).text());
  return rows.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((k, i) => [k, r[i]])));
};

// Airports named for a suburb that everyone thinks of as the big city's.
const METRO = {
  NRT: "Tokyo", HND: "Tokyo", EWR: "New York", LGA: "New York", JFK: "New York", IAD: "Washington", DCA: "Washington",
  ICN: "Seoul", GMP: "Seoul", KIX: "Osaka", ITM: "Osaka", CDG: "Paris", ORY: "Paris", LHR: "London", LGW: "London",
  STN: "London", LTN: "London", LCY: "London", FCO: "Rome", CIA: "Rome", MXP: "Milan", LIN: "Milan", BGY: "Milan",
  TPE: "Taipei", TSA: "Taipei", PEK: "Beijing", PKX: "Beijing", PVG: "Shanghai", SHA: "Shanghai", CAN: "Guangzhou",
  SZX: "Shenzhen", HKG: "Hong Kong", DXB: "Dubai", DWC: "Dubai", ORD: "Chicago", MDW: "Chicago", YYZ: "Toronto",
  YTZ: "Toronto", YUL: "Montreal", SEA: "Seattle", DFW: "Dallas", DAL: "Dallas", IAH: "Houston", HOU: "Houston",
  SIN: "Singapore", BKK: "Bangkok", DMK: "Bangkok", CTS: "Sapporo", NGO: "Nagoya", MEX: "Mexico City",
  GRU: "São Paulo", GIG: "Rio de Janeiro", EZE: "Buenos Aires", AMS: "Amsterdam", FRA: "Frankfurt", MUC: "Munich",
  ZRH: "Zurich", BCN: "Barcelona", MAD: "Madrid", LIS: "Lisbon", CPH: "Copenhagen", ARN: "Stockholm", OSL: "Oslo",
  IST: "Istanbul", SAW: "Istanbul", DEL: "Delhi", BOM: "Mumbai", SYD: "Sydney", MEL: "Melbourne", AKL: "Auckland",
  MIA: "Miami", BOS: "Boston", LAX: "Los Angeles", MSP: "Minneapolis", DTW: "Detroit", PHL: "Philadelphia",
  YVR: "Vancouver", HNL: "Honolulu", OGG: "Maui", KOA: "Kona", LIH: "Kauai", SFO: "San Francisco",
};

const countries = Object.fromEntries((await table("countries.csv")).map((c) => [c.code, c.name]));
const rank = { large_airport: 0, medium_airport: 1, small_airport: 2, seaplane_base: 3, heliport: 4 };
const out = {};
for (const a of (await table("airports.csv")).sort((a, b) => (rank[a.type] ?? 9) - (rank[b.type] ?? 9))) {
  const code = a.iata_code?.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code) || out[code] || a.type === "closed") continue;
  const city = METRO[code] || (a.municipality || a.name).replace(/\s*\(.*\)\s*/g, " ").trim();
  out[code] = [a.name, city, countries[a.iso_country] || a.iso_country,
    Math.round(+a.latitude_deg * 100) / 100, Math.round(+a.longitude_deg * 100) / 100];
}
await Bun.write(new URL("./airports.json", import.meta.url), JSON.stringify(out));
console.log(Object.keys(out).length, "airports");
