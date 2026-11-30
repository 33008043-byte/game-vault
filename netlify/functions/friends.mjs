// Game Vault accounts for Failrooms friends (used by room-shim.js outside claude.ai).
// No personal info: a player is a random id + secret key made on their device, plus the
// in-game username they chose. Only the owner (with the key) can change their own data.
// POST /api/fr {op:'get'|'set'|'find', id, key, path?, data?, name?}
import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";

const ID = /^[a-z0-9]{16,40}$/;
const KEY = /^[a-z0-9]{24,80}$/;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, n);

// which documents a game may use, and whether the owner's key is needed to read them
function route(path, me) {
  let m = /^players\/([a-z0-9]{16,40})$/.exec(path);
  if (m) return { key: "players/" + m[1], owner: m[1], publicRead: true };
  m = /^data\/users\/([a-z0-9]{16,40})\/(profile|friends)$/.exec(path);
  if (m) return { key: "users/" + m[1] + "/" + m[2], owner: m[1], publicRead: false };
  return null;
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const id = String(b.id || ""), key = String(b.key || "");
  if (!ID.test(id) || !KEY.test(key)) return json({ error: "bad id" }, 400);
  const store = getStore({ name: "failrooms-friends", consistency: "strong" });

  // the first time an id is seen, it is claimed by that key; after that the key must match
  const authKey = "auth/" + id, have = await store.get(authKey);
  if (!have) await store.set(authKey, sha(key));
  else if (have !== sha(key)) return json({ error: "wrong key" }, 403);

  if (b.op === "find") {
    const q = clean(b.name, 14).toLowerCase();
    if (!q) return json({ rows: [] });
    const { blobs } = await store.list({ prefix: "name/" + encodeURIComponent(q) + "/" });
    const rows = [];
    for (const x of blobs.slice(0, 8)) {
      const pid = x.key.split("/").pop();
      const v = await store.get("players/" + pid, { type: "json" });
      if (v && v.nameL === q) rows.push({ id: pid, v });
    }
    return json({ rows });
  }

  const r = route(String(b.path || ""), id);
  if (!r) return json({ error: "not allowed" }, 403);

  if (b.op === "get") {
    if (!r.publicRead && r.owner !== id) return json({ error: "not yours" }, 403);
    const v = await store.get(r.key, { type: "json" });
    return json({ exists: v != null, data: v });
  }

  if (b.op === "set") {
    if (r.owner !== id) return json({ error: "not yours" }, 403);
    const d = b.data && typeof b.data === "object" ? b.data : {};
    if (JSON.stringify(d).length > 20000) return json({ error: "too big" }, 413);
    if (r.key.startsWith("players/")) {
      const name = clean(d.name, 14) || "Wanderer", nameL = name.toLowerCase();
      const old = await store.get(r.key, { type: "json" });
      // "since" = when this player took this username (the server decides, so nobody can jump the queue)
      const since = old && old.nameL === nameL && typeof old.since === "number" ? old.since : Date.now();
      const v = { name, nameL, since, code: /^[a-z0-9]{5}$/.test(d.code) ? d.code : "", lv: clean(d.lv, 24), n: Math.max(0, Math.min(8, d.n | 0)), ts: Date.now() };
      if (old && old.nameL !== nameL) await store.delete("name/" + encodeURIComponent(old.nameL) + "/" + id);
      if (!old || old.nameL !== nameL) await store.set("name/" + encodeURIComponent(nameL) + "/" + id, "1");
      await store.setJSON(r.key, v);
    } else {
      await store.setJSON(r.key, d);
    }
    return json({ ok: true });
  }
  return json({ error: "bad op" }, 400);
};

export const config = { path: "/api/fr" };
