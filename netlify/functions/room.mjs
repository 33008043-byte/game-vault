// Game Vault online-room relay (backup for player-to-player PeerJS links).
// When two players can't link up directly (strict wifi, school networks, a blocked
// PeerJS server), the room shim in each game swaps state through here instead.
// POST /api/room {"r":"gambit-abc12","id":"p123","p":{...}}  -> {"peers":{"p456":{...}}}
// POST /api/room {"r":"gambit-abc12","id":"p123","leave":1}  -> removes that player
// Each room is one small entry in Netlify Blobs. Players not heard from for 8 s drop out.
// No personal info: just random player ids made by the game and the game's own state.
import { getStore } from "@netlify/blobs";

const ROOM = /^[a-z0-9_-]{1,80}$/i;
const PID = /^[a-z0-9_-]{1,64}$/i;
const STALE = 8000;
const MAX_PRESENCE = 24000;   // characters of JSON per player
const MAX_PLAYERS = 12;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const room = String((b && b.r) || ""), id = String((b && b.id) || "");
  if (!ROOM.test(room) || !PID.test(id)) return json({ error: "bad room or id" }, 400);

  const store = getStore({ name: "game-rooms", consistency: "strong" });
  const now = Date.now();
  let all = {};
  try { all = (await store.get(room, { type: "json" })) || {}; } catch { all = {}; }

  // forget players that went quiet
  for (const k of Object.keys(all)) if (!all[k] || now - all[k].t > STALE) delete all[k];

  if (b.leave) {
    delete all[id];
  } else {
    const p = b.p && typeof b.p === "object" ? b.p : {};
    if (JSON.stringify(p).length > MAX_PRESENCE) return json({ error: "too big" }, 413);
    if (!all[id] && Object.keys(all).length >= MAX_PLAYERS) return json({ error: "room full" }, 409);
    all[id] = { t: now, p };
  }

  if (Object.keys(all).length) await store.setJSON(room, all);
  else await store.delete(room);

  const peers = {};
  for (const k of Object.keys(all)) if (k !== id) peers[k] = all[k].p;
  return json({ peers, now });
};

export const config = { path: "/api/room" };
