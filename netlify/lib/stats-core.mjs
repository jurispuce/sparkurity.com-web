// Cookieless, aggregate-only site statistics.
//
// What is stored: one JSON document per day holding plain counters
//   { total, pages{path:n}, refs{host:n}, sources{utm_source:n}, countries{CC:n}, devices{kind:n}, events{name:n} }
// What is never stored or logged here: IP address, user agent, cookies, any visitor or session identifier,
// query strings, full referrer URLs. There are therefore no "unique visitor" numbers, by design.

const MAX_KEYS = 2000;          // cap per counter group per day, so junk requests cannot grow a document without limit
const BOT_RE = /bot|crawl|spider|slurp|preview|monitor|headless|lighthouse|pingdom|uptime|curl|wget|python|scrapy|httpclient|go-http|facebookexternalhit|whatsapp|gptbot|claudebot|bytespider/i;

export const dayKey = (date = new Date(), tz = "Europe/Riga") =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

export function cleanPath(p) {
  if (typeof p !== "string" || !p.startsWith("/")) return null;
  p = p.split(/[?#]/)[0].replace(/\/{2,}/g, "/").slice(0, 200);     // never keep query strings or fragments
  return /^[\w\-./~%]+$/.test(p) ? p : null;
}
export function cleanHost(h, ownHost) {
  if (typeof h !== "string" || !h) return null;
  h = h.toLowerCase().replace(/^www\./, "").slice(0, 100);
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return null;
  return ownHost && h === ownHost.toLowerCase().replace(/^www\./, "") ? null : h;
}
const cleanToken = (v, max = 40) => (typeof v === "string" && /^[a-z0-9_.-]{1,60}$/i.test(v) ? v.toLowerCase().slice(0, max) : null);
export const deviceKind = (ua = "") => (/ipad|tablet/i.test(ua) ? "tablet" : /mobi|iphone|android/i.test(ua) ? "mobile" : "desktop");
export const isBot = (ua = "") => !ua || BOT_RE.test(ua);

/** Turns one beacon into counter increments. `ua` is only inspected here and then dropped. */
export function toIncrements(body, { ua, country, ownHost }) {
  if (!body || typeof body !== "object" || isBot(ua)) return null;
  const inc = [];
  const event = cleanToken(body.e);
  if (event) inc.push(["events", event]);
  else {
    const path = cleanPath(body.p);
    if (!path) return null;
    inc.push(["total"], ["pages", path], ["devices", deviceKind(ua)]);
    const own = ownHost.toLowerCase().replace(/^www\./, "");
    const from = typeof body.r === "string" ? body.r.toLowerCase().replace(/^www\./, "") : "";
    inc.push(["refs", from && from === own ? "(internal)" : cleanHost(body.r, ownHost) || "(direct)"]);
    const src = cleanToken(body.s);
    if (src) inc.push(["sources", src]);
    inc.push(["countries", /^[A-Z]{2}$/.test(country || "") ? country : "??"]);
  }
  return inc;
}

export function applyIncrements(doc, inc) {
  doc = doc || {};
  for (const [group, key] of inc) {
    if (!key) { doc[group] = (doc[group] || 0) + 1; continue; }
    const g = (doc[group] ||= {});
    if (!(key in g) && Object.keys(g).length >= MAX_KEYS) g["(other)"] = (g["(other)"] || 0) + 1;
    else g[key] = (g[key] || 0) + 1;
  }
  return doc;
}

/** Read-modify-write with an optimistic lock, so parallel hits do not overwrite each other. */
export async function record(store, key, inc, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    const cur = await store.getWithMetadata(key, { type: "json" });
    const next = applyIncrements(cur?.data, inc);
    const res = await store.setJSON(key, next, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (res?.modified !== false) return true;
    await new Promise((r) => setTimeout(r, 15 + Math.random() * 40 * (i + 1)));
  }
  return false;   // lost the race repeatedly: drop this hit rather than block the visitor
}

export async function report(store, days, tz) {
  days = Math.min(Math.max(parseInt(days, 10) || 30, 1), 400);
  const keys = [];
  for (let i = days - 1; i >= 0; i--) keys.push(dayKey(new Date(Date.now() - i * 86400000), tz));
  const docs = await Promise.all(keys.map((k) => store.get("day/" + k, { type: "json" }).catch(() => null)));
  const sum = { total: 0, pages: {}, refs: {}, sources: {}, countries: {}, devices: {}, events: {} };
  const perDay = keys.map((date, i) => {
    const d = docs[i] || {};
    sum.total += d.total || 0;
    for (const g of ["pages", "refs", "sources", "countries", "devices", "events"])
      for (const [k, n] of Object.entries(d[g] || {})) sum[g][k] = (sum[g][k] || 0) + n;
    return { date, views: d.total || 0 };
  });
  const top = (o, n = 50) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, count]) => ({ key, count }));
  return { days, from: keys[0], to: keys[keys.length - 1], timezone: tz, total: sum.total, perDay,
    pages: top(sum.pages), referrers: top(sum.refs), sources: top(sum.sources), countries: top(sum.countries),
    devices: top(sum.devices), events: top(sum.events) };
}
