// POST /api/hit - counts one page view or event. Stores aggregate counters only (see ../lib/stats-core.mjs).
import { getStore } from "@netlify/blobs";
import { dayKey, record, toIncrements } from "../lib/stats-core.mjs";

const TZ = process.env.STATS_TZ || "Europe/Riga";
const empty = (status = 204) => new Response(null, { status, headers: { "cache-control": "no-store" } });

export default async (req, context) => {
  if (req.method !== "POST") return empty(405);
  const url = new URL(req.url);
  // same-site requests only
  const origin = req.headers.get("origin");
  if (origin) { try { if (new URL(origin).host !== url.host) return empty(403); } catch { return empty(403); } }
  // count the live site only, not deploy previews
  const deployContext = context?.deploy?.context || process.env.CONTEXT;   // runtime context first; CONTEXT is a build-time variable
  if (deployContext && deployContext !== "production") return empty();

  let body;
  try { body = JSON.parse((await req.text()).slice(0, 2000)); } catch { return empty(400); }
  // The user agent is read once to drop bots and pick desktop / mobile / tablet; it is not stored.
  // The country comes from Netlify's edge; this function never reads the IP address.
  const inc = toIncrements(body, { ua: req.headers.get("user-agent") || "", country: context?.geo?.country?.code, ownHost: url.hostname });
  if (!inc) return empty();
  try { await record(getStore("site-stats"), "day/" + dayKey(new Date(), TZ), inc); } catch (e) { console.error("stats write failed:", e?.message); }
  return empty();
};

export const config = { path: "/api/hit" };
