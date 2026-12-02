// GET /api/stats?days=30 - aggregated counters for the dashboard at /stats/.
// Protected by the STATS_TOKEN environment variable (send it as "Authorization: Bearer <token>").
// Set STATS_PUBLIC=true to make the numbers readable by anyone.
import { getStore } from "@netlify/blobs";
import { report } from "../lib/stats-core.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function sameString(a, b) {           // constant-time comparison
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default async (req) => {
  if (req.method !== "GET") return json({ error: "method" }, 405);
  if (process.env.STATS_PUBLIC !== "true") {
    const token = process.env.STATS_TOKEN || "";
    const given = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "STATS_TOKEN is not set for this site" }, 503);
    if (!sameString(given, token)) return json({ error: "unauthorized" }, 401);
  }
  const days = new URL(req.url).searchParams.get("days");
  return json(await report(getStore("site-stats"), days, process.env.STATS_TZ || "Europe/Riga"));
};

export const config = { path: "/api/stats" };
