// Game Vault visit counter.
// GET  /api/visits          -> {"counts":{"lz":12,"qq":5,...}}
// POST /api/visits {"id":"lz"} -> adds one visit to that game
// Counts are kept in Netlify Blobs (one small entry per game).
import { getStore } from "@netlify/blobs";

const ID = /^[a-z0-9-]{1,40}$/i;
const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

export default async (req) => {
  const store = getStore({ name: "game-visits", consistency: "strong" });

  if (req.method === "POST") {
    let id = "";
    try { id = String((await req.json()).id || ""); } catch {}
    if (!ID.test(id)) return json({ error: "bad id" }, 400);
    const n = Number(await store.get(id)) || 0;
    await store.set(id, String(n + 1));
    return json({ id, count: n + 1 });
  }

  if (req.method === "GET") {
    const { blobs } = await store.list();
    const counts = {};
    await Promise.all(
      blobs.slice(0, 500).map(async (b) => { counts[b.key] = Number(await store.get(b.key)) || 0; })
    );
    return json({ counts }, 200, { "cache-control": "public, max-age=30" });
  }

  return json({ error: "method not allowed" }, 405);
};

export const config = { path: "/api/visits" };
