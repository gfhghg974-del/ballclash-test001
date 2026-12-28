/*
 * Ball Clash game server for Cloudflare Workers + Durable Objects.
 * It speaks the same protocol as server.js, so the game needs no special code for rooms.
 *
 *   /ping             health check (also checks the Durable Objects still work today)
 *   /ws?r=<peer id>   one Durable Object per room: the host and everyone who joins it
 *   /api/rooms        the public room list
 *   /chat             global chat
 *   /api/signup|login|load|save   optional accounts (only used if the game is told to)
 *   /api/search       find players by in-game or account name (public profile: icon, title, description)
 *   /api/pub          publish the profile of a game account (accounts kept on the player's device)
 *   /api/ann          admins send an announcement to every player (checked against the admin password)
 *   /api/anns         recent announcements, for players who are not connected to global chat
 *   /api/fr/*, /api/dm/*   friends: requests, list, private messages (pushed live over /fchat)
 *   /api/gc/*         group chats;  /api/cp/*  chat pictures;  /api/img/get  pictures sent in chats
 *   /fchat            a player's own live line for friend messages (no public chat on it)
 *   /api/pk/*         Parkour: publish, list, play and like levels made in the level editor
 *   /bfw?s=<sea>&n=<n>  Ball Fruit official servers: one Durable Object per world, no player has to host
 *   /api/bfw?s=<sea>  how many players are on each official Ball Fruit server
 *   /bbw?id=<world>   Ball Blocks 2D worlds (public servers and player SMPs), one BFWorld Durable Object named "bb-<id>" per world
 *   /api/smp/*        Ball Blocks SMPs: list, create, edit (owner), pay the owner in Ball Clash coins, collect earnings
 *   /api/ac/code, /api/ac/look   the game uploads its sync code; admins can look a player up (works when they are offline)
 */
import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...CORS } });
const down = () => json({ error: "The game server is currently down. Try again later." }, 503);
const PEER_RE = /^[\w-]{3,40}$/;
const stub = (ns, name) => ns.get(ns.idFromName(name));

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      if (p === "/ping") { const ok = await stub(env.LOBBY, "lobby").ping(); return json({ ok: "ballclash", v: 12, web: 1, cf: 1, ann: 1, fr: 1, pk: 1, rn: 1, ac: 1, lb: 1, lbs: 1, acl: 1, sb: 1, br: 1, pku2: 1, bfw: 1, el: 1, lobby: ok }); }
      if (p === "/ws") {
        const r = url.searchParams.get("r") || "";
        if (!PEER_RE.test(r) || req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
        return await stub(env.ROOM, r).fetch(req);
      }
      if (p === "/chat") {
        if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
        return await stub(env.CHAT, "global").fetch(req);
      }
      if (p === "/fchat") {
        if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
        return await stub(env.CHAT, "friends").fetch(req);
      }
      if (p === "/bfw") {
        const s = +url.searchParams.get("s"), n = +url.searchParams.get("n");
        if (!(s >= 1 && s <= 4 && Math.floor(s) === s) || !(n >= 1 && n <= BFW_N) || req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
        return await stub(env.BFW, "bfw-" + s + "-" + n).fetch(req);
      }
      if (p === "/api/bfw") {
        const s0 = +url.searchParams.get("s"), s = s0 >= 2 && s0 <= 4 ? Math.floor(s0) : 1, out = [];
        for (let n = 1; n <= BFW_N; n++) { let c = 0; try { c = await stub(env.BFW, "bfw-" + s + "-" + n).count(); } catch (e) {} out.push({ n, c, mx: BFW_MAX }); }
        return json({ s, servers: out });
      }
      if (p === "/bbw") {
        const id = String(url.searchParams.get("id") || "");
        if (!BB_ID.test(id) || req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
        return await stub(env.BFW, "bb-" + id).fetch(req);
      }
      if (p === "/api/rooms") return json({ rooms: await stub(env.LOBBY, "lobby").list() });
      if (p.startsWith("/api/")) {
        let body = {};
        if (req.method === "POST") { const t = await req.text(); if (t.length > 300000) return json({ error: "Too big" }, 413); try { body = JSON.parse(t || "{}"); } catch (e) { return json({ error: "Bad request" }, 400); } }
        const r = await stub(env.ACC, "accounts").api(p, body, req.headers.get("authorization") || "", req.headers.get("cf-connecting-ip") || "?");
        // friends: who is online, and live delivery of messages / requests
        if (r.status === 200 && r.body) {
          const FC = () => stub(env.CHAT, "friends");
          try {
            if (p === "/api/fr/get" && r.body.fr) { const on = await FC().online(r.body.fr.map(f => f.ln)); for (const f of r.body.fr) f.on = on.includes(f.ln) ? 1 : 0; }
            if (r.body.push) { for (const [ln, msg] of r.body.push) await FC().push(ln, JSON.stringify(msg)); delete r.body.push; }
          } catch (e) {}
        }
        // a new announcement goes straight to everyone connected to global chat
        if (p === "/api/ann" && r.status === 200 && r.body && r.body.a) { try { await stub(env.CHAT, "global").bcast(JSON.stringify(Object.assign({ t: "ann" }, r.body.a))); } catch (e) {} }
        return json(r.body, r.status);
      }
      if (p === "/" || p === "") return new Response("Ball Clash server is running.", { headers: { "content-type": "text/plain", ...CORS } });
      return new Response("Not found", { status: 404, headers: CORS });
    } catch (e) {
      // Most often: today's free limit is used up. The game falls back to its backup servers.
      return down();
    }
  },
};

/* ---------------- one room: a host and the players connected to it ---------------- */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(req) {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ id: "", host: false, c: [], pub: null });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  att(ws) { return ws.deserializeAttachment() || { id: "", host: false, c: [], pub: null }; }
  host() { for (const ws of this.ctx.getWebSockets()) { const a = this.att(ws); if (a.host) return [ws, a]; } return [null, null]; }
  byId(id) { for (const ws of this.ctx.getWebSockets()) if (this.att(ws).id === id) return ws; return null; }
  byCid(cid, notWs) { for (const ws of this.ctx.getWebSockets()) { if (ws === notWs) continue; if (this.att(ws).c.includes(cid)) return ws; } return null; }
  out(ws, o) { try { ws && ws.send(typeof o === "string" ? o : JSON.stringify(o)); } catch (e) {} }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 250000) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const a = this.att(ws);
    switch (m.k) {
      case "reg": {
        if (a.id) return;
        let id = typeof m.id === "string" && PEER_RE.test(m.id) ? m.id : "";
        if (id) { // a host claiming this room
          const [h] = this.host();
          if (h && h !== ws) return this.out(ws, { k: "err", type: "unavailable-id" });
          a.host = true;
        } else id = "c" + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
        a.id = id; ws.serializeAttachment(a);
        return this.out(ws, { k: "open", id, cf: 1 });
      }
      case "pub": {
        if (!a.host) return;
        const i = m.info;
        a.pub = i && typeof i === "object" ? { n: String(i.n || "").slice(0, 16), p: +i.p | 0, mx: +i.mx | 0, map: String(i.map || "").slice(0, 16), ph: String(i.ph || "").slice(0, 8), sl: i.sl ? 1 : 0, nc: String(i.nc || "").slice(0, 12) } : null;
        ws.serializeAttachment(a);
        const key = JSON.stringify(a.pub), now = Date.now();
        if (key !== this.lastPub || now - (this.lastPubT || 0) > 20000) {
          this.lastPub = key; this.lastPubT = now;
          try { await stub(this.env.LOBBY, "lobby").set(a.id, a.pub); } catch (e) {}
        }
        return;
      }
      case "conn": {
        if (!a.id || typeof m.cid !== "string" || m.cid.length > 40) return;
        const [h, ha] = this.host();
        if (!h || ha.id !== m.to) return this.out(ws, { k: "err", type: "peer-unavailable", cid: m.cid });
        if (!a.c.includes(m.cid)) { a.c.push(m.cid); if (a.c.length > 8) a.c.shift(); ws.serializeAttachment(a); }
        if (!ha.c.includes(m.cid)) { ha.c.push(m.cid); h.serializeAttachment(ha); }
        this.out(h, { k: "conn", from: a.id, cid: m.cid });
        return this.out(ws, { k: "ack", cid: m.cid });
      }
      case "data": case "close": {
        if (!a.c.includes(m.cid)) return;
        const other = this.byCid(m.cid, ws);
        if (m.k === "close") { this.drop(ws, a, m.cid); if (other) { this.drop(other, this.att(other), m.cid); this.out(other, { k: "close", cid: m.cid }); } return; }
        return this.out(other, raw); // same shape: {k:'data',cid,d}
      }
    }
  }
  drop(ws, a, cid) { const i = a.c.indexOf(cid); if (i >= 0) { a.c.splice(i, 1); try { ws.serializeAttachment(a); } catch (e) {} } }
  async gone(ws) {
    const a = this.att(ws);
    for (const cid of a.c) { const o = this.byCid(cid, ws); if (o) { this.drop(o, this.att(o), cid); this.out(o, { k: "close", cid }); } }
    if (a.host) {
      try { await stub(this.env.LOBBY, "lobby").set(a.id, null); } catch (e) {}
      this.lastPub = null;
    }
  }
  async webSocketClose(ws, code) { await this.gone(ws); try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  async webSocketError(ws) { await this.gone(ws); }
}

/* ---------------- the public room list ---------------- */
export class Lobby extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.rooms = new Map(); }
  async ping() { return true; }
  async set(id, pub) {
    if (!pub) this.rooms.delete(id); else this.rooms.set(id, { pub, t: Date.now() });
  }
  async list() {
    const now = Date.now(), out = [];
    for (const [id, r] of this.rooms) {
      if (now - r.t > 45000) { this.rooms.delete(id); continue; }
      out.push(Object.assign({ code: id.replace(/^ballclash-v1-/, "") }, r.pub));
    }
    return out;
  }
}

/* ---------------- global chat: everything sent is passed on to everyone else ---------------- */
export class Chat extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(req) {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const fr = new URL(req.url).pathname === "/fchat" ? 1 : 0;
    pair[1].serializeAttachment({ t: 0, n: 0, fr, ln: "" });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 4000) return;
    const at = ws.deserializeAttachment() || {};
    if (at.fr) {
      // the friends line only accepts "this is me" (checked by the accounts store); nothing is passed on
      let m; try { m = JSON.parse(raw); } catch (e) { return; }
      if (m && m.t === "hi") {
        let ln = ""; try { ln = await stub(this.env.ACC, "accounts").who(m); } catch (e) {}
        at.ln = ln || ""; ws.serializeAttachment(at);
        try { ws.send(JSON.stringify({ t: "hi", ok: ln ? 1 : 0 })); } catch (e) {}
      }
      return;
    }
    // a little flood protection: at most 8 messages per 4 seconds from one player
    const a = ws.deserializeAttachment() || { t: 0, n: 0 }, now = Date.now();
    if (now - a.t > 4000) { a.t = now; a.n = 0; }
    if (++a.n > 8) { ws.serializeAttachment(a); return; }
    ws.serializeAttachment(a);
    // only the server may send announcements: players can not fake one
    if (/"t"\s*:\s*"ann"/.test(raw)) return;
    for (const o of this.ctx.getWebSockets()) if (o !== ws) { try { o.send(raw); } catch (e) {} }
  }
  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  /* an announcement from an admin, sent to every connected player */
  bcast(raw) { for (const o of this.ctx.getWebSockets()) { try { o.send(raw); } catch (e) {} } return true; }
  /* friends line: send to one account's open games, and say who is online */
  push(ln, raw) { let n = 0; for (const o of this.ctx.getWebSockets()) { const a = o.deserializeAttachment() || {}; if (a.ln === ln) { try { o.send(raw); n++; } catch (e) {} } } return n; }
  online(list) { const set = new Set(); for (const o of this.ctx.getWebSockets()) { const a = o.deserializeAttachment() || {}; if (a.ln) set.add(a.ln); } return (list || []).filter(x => set.has(x)); }
}

/* ---------------- optional accounts (same API as server.js) ---------------- */
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
/* ---------- Y28: custom elements ---------- */
// keep only what the Ability maker can make (the game checks the numbers again with its own limits)
function elDef(d) {
  if (!d || typeof d !== "object" || d.pas || !Array.isArray(d.b)) return null;
  const b = d.b.slice(0, 8).map(x => { if (!x || typeof x !== "object" || !/^[a-z]{2,12}$/i.test(x.t)) return null; const o = { t: x.t }; for (const k of Object.keys(x).slice(0, 20)) { if (k === "t" || !/^[a-z]{1,4}$/i.test(k)) continue; const v = +x[k]; if (isFinite(v)) o[k] = Math.max(-5000, Math.min(5000, v)); } return o; }).filter(Boolean);
  if (!b.length) return null;
  const o = { n: String(d.n || "").replace(/[<>&"'\\]/g, "").trim().slice(0, 20) || "Custom", col: /^#[0-9a-f]{6}$/i.test(d.col) ? d.col : "#ff7b3a", cd: Math.max(1, Math.min(20, +d.cd || 6)), b };
  if (d.adv) o.adv = 1;
  if (typeof d.ic === "string" && /^[a-z0-9]{2,20}$/.test(d.ic) && !/^cu/.test(d.ic)) o.ic = d.ic;
  return o;
}
// two abilities are "too similar" when they do the same steps in the same order and the numbers are within about 15%
function elSim(a, b) {
  if (!a || !b || a.b.length !== b.b.length) return false;
  for (let i = 0; i < a.b.length; i++) if (a.b[i].t !== b.b[i].t) return false;
  let s = 0, n = 0;
  for (let i = 0; i < a.b.length; i++) { const x = a.b[i], y = b.b[i], ks = new Set([...Object.keys(x), ...Object.keys(y)]); ks.delete("t"); for (const k of ks) { const u = +x[k] || 0, v = +y[k] || 0; s += Math.abs(u - v) / Math.max(Math.abs(u), Math.abs(v), 1); n++; } }
  s += Math.abs(a.cd - b.cd) / Math.max(a.cd, b.cd, 1); n++;
  return s / n < 0.15;
}
function badWord(s) { const t = String(s || "").toLowerCase().replace(/[^a-z]/g, ""); return /(fuck|shit|bitch|cunt|nigg|fag|rape|porn|sex|dick|pussy|whore|slut|nazi|hitler|kys)/.test(t); }
async function hashPw(pw, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: enc.encode(salt), iterations: 20000, hash: "SHA-256" }, k, 256));
}
const BAN_PUB = { kty: "EC", crv: "P-256", x: "CO3v1likwxTl6OLX9U4t6Hy6U-l2HxCu4KKekJtp19o", y: "h4OhuozQ1233bWXIT9RNVO3nrVp32yOY42m9iBlEn84", ext: true };
let BAN_KEY = null;
const b64u = s => { const t = atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), a = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) a[i] = t.charCodeAt(i); return a; };
/* checks a message signed with a ban key (owner and admins) */
async function sigOk(msg, sig) {
  try { if (typeof sig !== "string" || sig.length > 200) return false; BAN_KEY = BAN_KEY || await crypto.subtle.importKey("jwk", BAN_PUB, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]); return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, BAN_KEY, b64u(sig), enc.encode(msg)); } catch { return false; }
}
const AC_BAN = 3 * 864e5;
// Y16: coin/ability bans from before this date were often caused by admin tools or the event shop, so they are lifted
const AC_AMN16 = Date.UTC(2026, 11, 16, 12); // Y19: coin/ability bans before this (e.g. after a power loss) are lifted
// where legit coins and abilities came from (the game reports these; only trusted when the game files are unchanged)
const AC_LGW = ["admin", "event", "trade", "code", "import", "packs", "play", "market", "secret", "game", "click"];
const validName = u => typeof u === "string" && /^[A-Za-z0-9_]{3,16}$/.test(u);
/* a picture sent in chat (the game shrinks it first). Only real image data is kept. */
const cleanImg = (s, max) => typeof s === "string" && s.length <= max && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(s) ? s : "";
const cleanTxt = (s, n) => String(s || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, n);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const CHAT_KEEP = 300, IMG_MAX = 230000;
const validPw = p => typeof p === "string" && p.length >= 4 && p.length <= 100;
/* the public part of an account: what other players see when they search */
const ADMIN_HASH = "a5f587e017dadec323304e169cc907528419da5612ced3bd5ba7d88cf256626d";
const TITLES = ["owner", "high", "noob", "met", "kill", "pro", "inv", "legend", "bug"];
function pubProf(u) {
  const pr = (u.save && typeof u.save.prof === "object" && u.save.prof) || {};
  const c = u.cfg && typeof u.cfg === "object" ? u.cfg : {};
  const cfg = { color: /^#[0-9a-fA-F]{6}$/.test(c.color) ? c.color : "#9aa0b5" };
  for (const k of ["face", "hat", "ext", "pat", "nb"]) cfg[k] = Math.max(0, Math.min(200, c[k] | 0));
  const ig = String(c.name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 16);
  return { name: u.name, ig, t: TITLES.includes(pr.t) ? pr.t : "noob", d: String(pr.d || "").slice(0, 150), bg: Math.max(0, Math.min(60, pr.bg | 0)), cfg };
}
/* keys for one account's public profile: p:<account> and n:<in-game name>:<account> (so both names can be searched) */
function profKeys(ln, u) {
  const pp = pubProf(u), o = { ["p:" + ln]: pp };
  if (pp.ig) o["n:" + pp.ig.toLowerCase() + ":" + ln] = ln;
  return o;
}
export class Accounts extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.hits = new Map(); }
  limited(ip, max) { const now = Date.now(), h = (this.hits.get(ip) || []).filter(t => now - t < 60000); h.push(now); this.hits.set(ip, h); return h.length > (max || 20); }
  /* one time: index every account that existed before search did */
  async buildIndex() {
    const S = this.ctx.storage;
    if (this.idx || await S.get("idx2")) { this.idx = 1; return; }
    let start;
    for (;;) {
      const page = await S.list({ prefix: "u:", limit: 256, ...(start ? { startAfter: start } : {}) });
      if (!page.size) break;
      const put = {};
      for (const [k, u] of page) { start = k; if (u && u.name) { Object.assign(put, profKeys(k.slice(2), u)); u.ig = (pubProf(u).ig || "").toLowerCase(); } }
      if (Object.keys(put).length) await S.put(put);
      if (page.size < 256) break;
    }
    await S.put("idx2", 1); this.idx = 1;
  }
  /* the in-game name changed: drop the old search entry */
  async reindex(ln, u) {
    const ig = (pubProf(u).ig || "").toLowerCase();
    if (u.ig !== undefined && u.ig !== ig && u.ig) await this.ctx.storage.delete("n:" + u.ig + ":" + ln);
    u.ig = ig;
  }
  /* who is asking: a signed-in online account (token), or a device account that published its profile (name + key) */
  async who(b) {
    const S = this.ctx.storage;
    if (b && typeof b.tok === "string" && /^\w{20,80}$/.test(b.tok)) {
      const ln = await S.get("t:" + b.tok); const u = ln && await S.get("u:" + ln);
      return u && (u.tok || []).includes(b.tok) ? ln : "";
    }
    if (b && validName(b.u) && typeof b.k === "string" && b.k.length >= 20 && b.k.length <= 128) {
      const ln = b.u.toLowerCase(), kh = hex(await crypto.subtle.digest("SHA-256", enc.encode("bcpub|" + b.k)));
      return (await S.get("k:" + ln)) === kh ? ln : "";
    }
    return "";
  }
  async moveAcct(ol, nl, nu) {
    const S = this.ctx.storage, same = ol === nl, sw = x => x === ol ? nl : x;
    const u = await S.get("u:" + ol);
    if (u) {
      u.name = nu; const put = { ["u:" + nl]: u }; for (const t of u.tok || []) put["t:" + t] = nl;
      const pp = await S.get("p:" + ol); if (pp && pp.ig) await S.delete("n:" + pp.ig.toLowerCase() + ":" + ol);
      if (!same) await S.delete(["u:" + ol, "p:" + ol]);
      await S.put(Object.assign(put, profKeys(nl, u)));
    } else {
      const pp = await S.get("p:" + ol);
      if (pp) { if (pp.ig) await S.delete("n:" + pp.ig.toLowerCase() + ":" + ol); if (!same) await S.delete("p:" + ol); pp.name = nu; const put = { ["p:" + nl]: pp }; if (pp.ig) put["n:" + pp.ig.toLowerCase() + ":" + nl] = nl; await S.put(put); }
    }
    if (same) return;
    const kh = await S.get("k:" + ol); if (kh) { await S.put("k:" + nl, kh); await S.delete("k:" + ol); }
    const F = await S.get("f:" + ol);
    if (F) {
      await S.put("f:" + nl, F); await S.delete("f:" + ol);
      for (const x of new Set([...(F.fr || []), ...(F.in || []), ...(F.out || [])])) {
        const G = await S.get("f:" + x); if (!G) continue;
        G.fr = (G.fr || []).map(sw); G.in = (G.in || []).map(sw); G.out = (G.out || []).map(sw);
        if (G.un && G.un[ol] != null) { G.un[nl] = G.un[ol]; delete G.un[ol]; }
        await S.put("f:" + x, G);
        const ok = "dm:" + [ol, x].sort().join(":"), L = await S.get(ok);
        if (L) { for (const m of L) { if (m.f === ol) { m.f = nl; m.fu = nu; } if (m.to === ol) m.to = nl; } await S.put("dm:" + [nl, x].sort().join(":"), L); await S.delete(ok); }
      }
    }
    const L = await S.get("pki");
    if (L && L.some(e => e.byl === ol)) {
      for (const e of L) if (e.byl === ol) { e.byl = nl; const lv = await S.get("pk:" + e.id); if (lv) { lv.byl = nl; await S.put("pk:" + e.id, lv); } }
      await S.put("pki", L);
    }
  }
  /* an active ban on this account, or null */
  async banOf(ln) {
    const S = this.ctx.storage, x = ln && await S.get("ban:" + ln);
    if (!x) return null;
    if (x.d && Date.now() >= x.ts + x.d) { await S.delete("ban:" + ln); return null; }
    // amnesty: anti-cheat bans made before X99 were far too strict, so they are lifted
    if ((x.ac && !x.v) || (x.ac && (x.why === "coins" || x.why === "abilities") && x.ts < AC_AMN16)) { await S.delete("ban:" + ln); await S.delete("inv:" + ln); return null; }
    return x;
  }
  async me(b, auth) { const bm = /^Bearer (\w{20,80})$/.exec(auth || ""); return this.who(bm ? Object.assign({}, b, { tok: bm[1] }) : b); }
  /* X99: suspicious things are only flagged for admins; automatic bans only for impossible jumps */
  async acFlag(ln, why) { const k = "flag:" + ln, f = (await this.ctx.storage.get(k)) || { n: 0, why: [] }; f.n++; f.ts = Date.now(); if (!f.why.includes(why)) f.why.push(why); await this.ctx.storage.put(k, f); }
  async acBan(ln, why) { const x = { ts: Date.now(), d: AC_BAN, ac: 1, why, v: 99 }; await this.ctx.storage.put("ban:" + ln, x); return x; }
  /* anti-cheat: the game reports its own fingerprint and what the player owns; impossible jumps get the account banned */
  async anticheat(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body }), now = Date.now();
    if (p === "/api/ac/sync") {
      if (this.limited("y" + ip, 30)) return R(429, { error: "Slow down a little." });
      const me = await this.me(b, auth);
      if (!me) return R(401, { error: "Sign in again" });
      if (typeof b.dv === "string" && /^s[a-z0-9]{8,14}$/.test(b.dv)) await S.put("dv:" + me, b.dv);
      let ban = await this.banOf(me);
      // amnesty: anti-cheat bans from before X99 were too strict, so they are lifted
      if (ban) return R(200, { ban });
      let adm = b.adm && typeof b.adm === "object" && Math.abs(now - (+b.adm.ts || 0)) < 6e5 && await sigOk("acadm|" + me + "|" + b.adm.ts, b.adm.sig);
      // Y19: an admin signed in with the admin password is never banned for coins or abilities (admin tools), only flagged so others can see it
      if (!adm && typeof b.ap === "string" && b.ap.length > 0 && b.ap.length < 200 && hex(await crypto.subtle.digest("SHA-256", enc.encode("ballclash|" + b.ap))) === ADMIN_HASH) { adm = true; await this.acFlag(me, "admin"); }
      let fpOk = false;
      if (!adm) {
        fpOk = typeof b.fh === "string" && /^[0-9a-f]{64}$/.test(b.fh) && await sigOk("fp|" + b.fh, b.fs);
        if (!fpOk) await this.acFlag(me, "fp");
      }
      // coins and abilities the (unchanged) game says came from admin tools, event shops, trades, codes, packs...
      const lg = fpOk && b.lg && typeof b.lg === "object" ? b.lg : null;
      const lgC = lg ? Math.max(0, Math.min(1e12, +lg.c || 0)) : 0;
      const lgO = new Set(lg && Array.isArray(lg.o) ? lg.o.filter(x => typeof x === "string" && x.length <= 40).slice(0, 3000) : []);
      const lgW = lg && Array.isArray(lg.w) ? lg.w.filter(x => AC_LGW.includes(x)) : [];
      const o = Array.isArray(b.o) ? [...new Set(b.o.filter(x => typeof x === "string" && x.length <= 40))].slice(0, 3000) : [];
      const c = Math.max(0, Math.min(1e12, +b.c || 0));
      const prev = await S.get("inv:" + me);
      if (prev && !adm) {
        const dt = Math.max(0, Math.min(3600, (now - prev.t) / 1000)), earn = 30000 + dt * 60, had = new Set(prev.o || []);
        const added = o.filter(x => !had.has(x) && !lgO.has(x)).length, extra = added - 25, cj = c - lgC - prev.c - Math.max(0, +prev.cr || 0);
        let bad = "";
        if (cj > 1e9) bad = "coins";
        else if (added >= 175 && c - lgC >= prev.c) bad = "abilities";
        if (bad && !(prev.pend && now - prev.pend < 864e5)) {
          // Y19: never ban on the first odd jump. A crash or power loss can lose the game's list of where coins came from,
          // so the first one is only flagged for admins; a second odd jump within a day is still banned.
          await this.acFlag(me, bad);
          await S.put("inv:" + me, { c, o, t: now, adm: 0, pend: now });
          return R(200, { ok: 1, warn: 1 });
        }
        if (bad) { await S.put("inv:" + me, { c, o, t: now, adm: 0 }); return R(200, { ban: await this.acBan(me, bad) }); }
        if (cj > 12e6 + earn) await this.acFlag(me, "coins");
        else if (extra > 0 && prev.c + lgC + earn - c < extra * 300) await this.acFlag(me, "abilities");
        if (lgW.includes("admin")) await this.acFlag(me, "admin");
      }
      await S.put("inv:" + me, { c, o, t: now, adm: adm ? 1 : 0, pend: prev && prev.pend && now - prev.pend < 864e5 ? prev.pend : 0 });
      return R(200, { ok: 1 });
    }
    if (p === "/api/ac/code") {
      // Y23: the game keeps a copy of its sync code here, so admins can check a player when they are offline
      if (this.limited("q" + ip, 12)) return R(429, { error: "Slow down a little." });
      const me = await this.me(b, auth);
      if (!me) return R(401, { error: "Sign in again" });
      const code = typeof b.code === "string" ? b.code : "";
      if (!code.startsWith("BC1.") || code.length > 280000) return R(400, { error: "Bad code" });
      await S.put("sc:" + me, { code, t: now, v: String(b.v || "").slice(0, 12) });
      return R(200, { ok: 1 });
    }
    if (p === "/api/ac/look") {
      // Y23: admins look a player up: anti-cheat record (sent by every version), the last sync code (Y23+), and the online account save
      if (this.limited("l" + ip, 40)) return R(429, { error: "Slow down a little." });
      if (typeof b.ap !== "string" || !b.ap || b.ap.length > 200 || hex(await crypto.subtle.digest("SHA-256", enc.encode("ballclash|" + b.ap))) !== ADMIN_HASH) return R(403, { error: "Admins only" });
      const q = String(b.u || "").trim().toLowerCase().slice(0, 40); if (!q) return R(400, { error: "Type a name." });
      const found = new Set(); if (validName(q)) found.add(q);
      try { const L = await S.list({ prefix: "n:" + q + ":", limit: 10 }); for (const k of L.keys()) found.add(k.slice(("n:" + q + ":").length)); } catch (e) {}
      const out = [];
      for (const ln of [...found].slice(0, 8)) {
        const inv = await S.get("inv:" + ln), sc = await S.get("sc:" + ln), u = await S.get("u:" + ln), pp = await S.get("p:" + ln), ban = await S.get("ban:" + ln), flag = await S.get("flag:" + ln);
        if (!inv && !sc && !u && !pp) continue;
        out.push({ ln, name: (u && u.name) || (pp && pp.name) || ln, ig: (pp && pp.ig) || (u && pubProf(u).ig) || "", inv: inv ? { c: inv.c, n: (inv.o || []).length, o: (inv.o || []).slice(0, 3000), t: inv.t } : null, sc: sc || null, acct: u && u.save ? { save: u.save, cfg: u.cfg || null } : null, ban: ban || null, flag: flag || null, dv: (await S.get("dv:" + ln)) || "" });
      }
      return R(200, { list: out });
    }
    if (p === "/api/ac/st") {
      // hosts ask this when someone joins their game
      if (this.limited("z" + ip, 120)) return R(429, { error: "Slow down a little." });
      const ln = String(b.u || "").toLowerCase(); if (!validName(ln)) return R(200, { ok: 1 });
      const ban = await this.banOf(ln), inv = await S.get("inv:" + ln);
      return R(200, { ban: ban ? { ac: ban.ac ? 1 : 0 } : null, o: inv ? inv.o : null });
    }
    if (p === "/api/ac/ban") {
      // an admin or the owner bans an account (works when that player is offline too)
      if (this.limited("x" + ip, 30)) return R(429, { error: "Slow down a little." });
      const ln = String(b.u || "").toLowerCase(), ts = +b.ts || 0, d = Math.max(0, Math.min(31536e6, Math.floor(+b.d || 0)));
      if (!validName(ln) || typeof b.dv !== "string" || !/^s[a-z0-9]{8,14}$/.test(b.dv)) return R(400, { error: "Pick a player." });
      if (Math.abs(now - ts) > 6e5) return R(400, { error: "Your clock is off. Try again." });
      const msg = (b.ob ? "oban|" : "ban|") + b.dv + "|" + ts + (d ? "|" + d : "");
      if (!await sigOk(msg, b.sig)) return R(403, { error: "Add your ban key first." });
      const old = await this.banOf(ln); if (old && old.ob && !b.ob) return R(403, { error: "The owner banned this player already." });
      const r = String(b.r || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 80);
      await S.put("ban:" + ln, Object.assign({ ts, d, ob: b.ob ? 1 : 0, dv: b.dv, sig: b.sig }, r ? { r } : {}));
      return R(200, { ok: 1 });
    }
    if (p === "/api/ac/unban") {
      // the banned player's game passes on a signed unban from an admin or the owner
      if (this.limited("w" + ip, 30)) return R(429, { error: "Slow down a little." });
      const ln = String(b.u || "").toLowerCase(), ban = await this.banOf(ln);
      if (!ban) return R(200, { ok: 1 });
      if (+b.bt !== ban.ts || typeof b.dv !== "string") return R(400, { error: "That unban is for a different ban." });
      const ok = await sigOk("ounban|" + b.dv + "|" + b.bt, b.sig) || (!ban.ob && await sigOk("unban|" + b.dv + "|" + b.bt, b.sig));
      if (!ok) return R(403, { error: "Not a real unban." });
      await S.delete("ban:" + ln);
      return R(200, { ok: 1 });
    }
    return R(404, { error: "Not found" });
  }
  /* group chats: up to 30 people, started by a player with some of their friends. Anyone in it can add their own friends. */
  async groups(p, b, me, F, card) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body }), push = [];
    F.gc = F.gc || []; F.gun = F.gun || {};
    const sys = t => ({ id: newId(), f: "", sys: 1, m: t, ts: Date.now() });
    if (p === "/api/gc/list") {
      const m = F.gc.length ? await S.get(F.gc.map(x => "g:" + x)) : new Map();
      return R(200, { list: F.gc.map(x => m.get("g:" + x)).filter(Boolean).map(g => ({ id: g.id, n: g.n, pic: g.pic || "", mem: g.mem.length, own: g.own, un: F.gun[g.id] | 0, ts: g.ts })) });
    }
    if (p === "/api/gc/new") {
      if (F.gc.length >= 30) return R(400, { error: "You are in 30 group chats already." });
      const n = cleanTxt(b.n, 30) || "Group chat", mem = [me];
      for (const x of (Array.isArray(b.mem) ? b.mem : []).slice(0, 29)) { const l = String(x).toLowerCase(); if (validName(l) && F.fr.includes(l) && !mem.includes(l)) mem.push(l); }
      if (mem.length < 2) return R(400, { error: "Pick at least one friend." });
      const id = "g" + newId(), g = { id, n, own: me, mem, ts: Date.now(), pic: "" }, puts = { ["g:" + id]: g, ["gm:" + id]: [sys("@" + me + " made the group")] };
      F.gc.push(id); puts["f:" + me] = F;
      for (const x of mem) if (x !== me) { const H = await this.fget(x); H.gc = (H.gc || []).filter(y => y !== id).concat(id); puts["f:" + x] = H; push.push([x, { t: "gc", k: "add", g: id, n, by: me }]); }
      await S.put(puts); return R(200, { ok: 1, g, push });
    }
    const gid = String(b.g || ""), g = /^g[a-z0-9]{6,24}$/.test(gid) ? await S.get("g:" + gid) : null;
    if (!g || !g.mem.includes(me)) { if (F.gc.includes(gid)) { F.gc = F.gc.filter(x => x !== gid); await S.put("f:" + me, F); } return R(404, { error: "That group chat is gone." }); }
    const key = "gm:" + gid, others = g.mem.filter(x => x !== me);
    const tell = (msg) => { for (const x of others) push.push([x, msg]); };
    if (p === "/api/gc/get") {
      if (F.gun[gid]) { delete F.gun[gid]; await S.put("f:" + me, F); }
      return R(200, { g: Object.assign({}, g, { cards: await Promise.all(g.mem.map(card)) }), list: ((await S.get(key)) || []).slice(-CHAT_KEEP) });
    }
    if (p === "/api/gc/send") {
      const m = cleanTxt(b.m, 300), img = cleanImg(b.img, IMG_MAX);
      if (b.img && !img) return R(400, { error: "That picture is too big or not a picture." });
      if (!m && !img) return R(400, { error: "Type a message." });
      const pp = await S.get("p:" + me), msg = { id: newId(), f: me, fu: pp ? pp.name : me, fi: pp ? pp.ig : "", g: gid, m, ts: Date.now() }, puts = {};
      if (img) { msg.img = newId(); puts["im:" + msg.img] = { d: img, g: gid }; }
      puts[key] = ((await S.get(key)) || []).concat(msg).slice(-CHAT_KEEP);
      for (const x of others) { const H = await this.fget(x); H.gun = H.gun || {}; H.gun[gid] = Math.min(99, (H.gun[gid] | 0) + 1); puts["f:" + x] = H; }
      await S.put(puts); tell(Object.assign({ t: "gm", gn: g.n }, msg)); return R(200, { ok: 1, msg, push });
    }
    if (p === "/api/gc/add") {
      const x = String(b.to || "").toLowerCase();
      if (!validName(x) || !F.fr.includes(x)) return R(400, { error: "You can only add your friends." });
      if (g.mem.includes(x)) return R(200, { ok: 1 });
      if (g.mem.length >= 30) return R(400, { error: "A group chat can have 30 people." });
      const H = await this.fget(x); H.gc = H.gc || []; if (H.gc.length >= 30) return R(400, { error: "That player is in 30 group chats already." });
      g.mem.push(x); H.gc.push(gid); const list = ((await S.get(key)) || []).concat(sys("@" + me + " added @" + x)).slice(-CHAT_KEEP);
      await S.put({ ["g:" + gid]: g, ["f:" + x]: H, [key]: list }); push.push([x, { t: "gc", k: "add", g: gid, n: g.n, by: me }]); tell({ t: "gc", k: "upd", g: gid });
      return R(200, { ok: 1, push });
    }
    if (p === "/api/gc/leave" || p === "/api/gc/kick") {
      const x = p === "/api/gc/leave" ? me : String(b.to || "").toLowerCase();
      if (x !== me && g.own !== me) return R(403, { error: "Only the group owner can remove people." });
      if (!g.mem.includes(x)) return R(200, { ok: 1 });
      g.mem = g.mem.filter(y => y !== x); const H = x === me ? F : await this.fget(x); H.gc = (H.gc || []).filter(y => y !== gid); if (H.gun) delete H.gun[gid];
      if (!g.mem.length) { await S.delete(["g:" + gid, key]); await S.put("f:" + x, H); return R(200, { ok: 1 }); }
      if (g.own === x) g.own = g.mem[0];
      const list = ((await S.get(key)) || []).concat(sys(x === me ? "@" + me + " left" : "@" + me + " removed @" + x)).slice(-CHAT_KEEP);
      await S.put({ ["g:" + gid]: g, ["f:" + x]: H, [key]: list });
      for (const y of g.mem) if (y !== me) push.push([y, { t: "gc", k: "upd", g: gid }]); if (x !== me) push.push([x, { t: "gc", k: "rm", g: gid }]);
      return R(200, { ok: 1, push });
    }
    if (p === "/api/gc/edit") {
      if (g.own !== me) return R(403, { error: "Only the group owner can change the name or picture." });
      if (b.n != null) g.n = cleanTxt(b.n, 30) || g.n;
      if (b.pic !== undefined) { const pic = cleanImg(b.pic, 40000); if (b.pic && !pic) return R(400, { error: "That picture is too big." }); g.pic = pic; }
      await S.put("g:" + gid, g); tell({ t: "gc", k: "upd", g: gid }); return R(200, { ok: 1, g, push });
    }
    return R(404, { error: "Not found" });
  }
  async fget(ln) { const f = await this.ctx.storage.get("f:" + ln); return Object.assign({ fr: [], in: [], out: [], un: {} }, f || {}); }
  async exists(ln) { return !!(await this.ctx.storage.get("p:" + ln)); }
  async friends(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body });
    if (this.limited("f" + ip, 90)) return R(429, { error: "Slow down a little." });
    const bm = /^Bearer (\w{20,80})$/.exec(auth || "");
    const me = await this.who(bm ? Object.assign({}, b, { tok: bm[1] }) : b);
    if (!me) return R(401, { error: "Sign in to use friends." });
    const other = String(b.to || b.w || "").toLowerCase();
    const card = async ln => { const pp = await S.get("p:" + ln); return { ln, u: pp ? pp.name : ln, ig: pp ? pp.ig : "", t: pp ? pp.t : "noob", cfg: pp ? pp.cfg : null }; };
    const F = await this.fget(me);
    if (p === "/api/fr/get") {
      return R(200, { me, fr: await Promise.all(F.fr.map(card)), in: await Promise.all(F.in.map(card)), out: F.out.slice(), un: F.un, gun: F.gun || {}, gc: (F.gc || []).length });
    }
    if (p === "/api/emo/set") {
      const L = (Array.isArray(b.list) ? b.list : []).slice(0, 24).map(x => cleanImg(x, 6000) || "");
      if (L.some((x, i) => b.list[i] && !x)) return R(400, { error: "An emoji is too big." });
      if (L.some(Boolean)) await S.put("emo:" + me, L); else await S.delete("emo:" + me);
      return R(200, { ok: 1 });
    }
    // chat pictures: a small picture each player can pick for chats
    if (p === "/api/cp/set") {
      const img = cleanImg(b.img, 40000);
      if (b.img && !img) return R(400, { error: "That picture is too big." });
      if (img) await S.put("cp:" + me, img); else await S.delete("cp:" + me);
      return R(200, { ok: 1 });
    }
    if (p === "/api/cp/get") {
      const L = [...new Set((Array.isArray(b.ls) ? b.ls : []).map(x => String(x).toLowerCase()).filter(validName))].slice(0, 60);
      const m = L.length ? await S.get(L.map(x => "cp:" + x)) : new Map(), pics = {};
      for (const [k, v] of m) if (v) pics[k.slice(3)] = v;
      return R(200, { pics });
    }
    // pictures sent in chats are kept once and fetched by id, only by the people in that chat
    if (p === "/api/img/get") {
      const id = String(b.id || "");
      if (!/^[a-z0-9]{6,24}$/.test(id)) return R(400, { error: "Bad picture." });
      const x = await S.get("im:" + id);
      if (!x) return R(404, { error: "That picture is gone." });
      if (x.g) { const g = await S.get("g:" + x.g); if (!g || !g.mem.includes(me)) return R(403, { error: "That is not your chat." }); }
      else if (!(x.who || []).includes(me)) return R(403, { error: "That is not your chat." });
      return R(200, { img: x.d });
    }
    if (p.startsWith("/api/gc/")) return this.groups(p, b, me, F, card);
    if (!validName(other) || other === me) return R(400, { error: "Pick a player." });
    const G = await this.fget(other), push = [];
    const save = async () => { await S.put({ ["f:" + me]: F, ["f:" + other]: G }); };
    if (p === "/api/fr/req") {
      if (!(await this.exists(other))) return R(404, { error: "No player with that account name." });
      if (F.fr.includes(other)) return R(200, { ok: 1, msg: "You are already friends." });
      if (F.in.includes(other)) { // they asked first: now friends
        F.in = F.in.filter(x => x !== other); G.out = G.out.filter(x => x !== me); F.fr.push(me === other ? "" : other); G.fr.push(me);
        await save(); push.push([other, { t: "fr", k: "acc", u: me }]); return R(200, { ok: 1, msg: "You are now friends!", push });
      }
      if (F.fr.length >= 100) return R(400, { error: "You have 100 friends already." });
      if (!F.out.includes(other)) F.out.push(other); if (!G.in.includes(me)) G.in.push(me);
      F.out = F.out.slice(-50); G.in = G.in.slice(-50);
      await save(); push.push([other, { t: "fr", k: "req", u: me }]); return R(200, { ok: 1, msg: "Friend request sent.", push });
    }
    if (p === "/api/fr/acc") {
      if (!F.in.includes(other)) return R(400, { error: "No request from that player." });
      F.in = F.in.filter(x => x !== other); G.out = G.out.filter(x => x !== me);
      if (!F.fr.includes(other)) F.fr.push(other); if (!G.fr.includes(me)) G.fr.push(me);
      await save(); push.push([other, { t: "fr", k: "acc", u: me }]); return R(200, { ok: 1, push });
    }
    if (p === "/api/fr/dec") { F.in = F.in.filter(x => x !== other); F.out = F.out.filter(x => x !== other); G.out = G.out.filter(x => x !== me); G.in = G.in.filter(x => x !== me); await save(); return R(200, { ok: 1 }); }
    if (p === "/api/fr/rm") { F.fr = F.fr.filter(x => x !== other); G.fr = G.fr.filter(x => x !== me); await save(); push.push([other, { t: "fr", k: "rm", u: me }]); return R(200, { ok: 1, push }); }
    const key = "dm:" + [me, other].sort().join(":");
    if (p === "/api/dm/get") {
      if (F.un[other]) { delete F.un[other]; await S.put("f:" + me, F); }
      return R(200, { list: ((await S.get(key)) || []).slice(-CHAT_KEEP) });
    }
    if (p === "/api/dm/send") {
      if (!F.fr.includes(other)) return R(403, { error: "You can only message friends." });
      const m = String(b.m || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 300);
      let inv = null;
      if (b.inv && typeof b.inv === "object" && /^(room|dc)$/.test(b.inv.k) && /^[A-Z]{5}$/.test(b.inv.code)) inv = { k: b.inv.k, code: b.inv.code };
      const img = cleanImg(b.img, IMG_MAX);
      if (b.img && !img) return R(400, { error: "That picture is too big or not a picture." });
      if (!m && !inv && !img) return R(400, { error: "Type a message." });
      const pp = await S.get("p:" + me);
      const msg = { id: newId(), f: me, fu: pp ? pp.name : me, fi: pp ? pp.ig : "", to: other, m, inv, ts: Date.now() };
      const puts = {};
      if (img) { msg.img = newId(); puts["im:" + msg.img] = { d: img, who: [me, other] }; }
      const list = ((await S.get(key)) || []).concat(msg).slice(-CHAT_KEEP);
      G.un[me] = Math.min(99, (G.un[me] || 0) + 1);
      await S.put(Object.assign(puts, { [key]: list, ["f:" + other]: G }));
      push.push([other, Object.assign({ t: "dm" }, msg)]);
      return R(200, { ok: 1, msg, push });
    }
    return R(404, { error: "Not found" });
  }
  async parkour(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body });
    const idx = async () => (await S.get("pki")) || [];
    if (p === "/api/pk/list") {
      if (this.limited("l" + ip, 60)) return R(429, { error: "Slow down a little." });
      let L = await idx(); const q = String(b.q || "").toLowerCase().slice(0, 24);
      if (q) L = L.filter(x => x.n.toLowerCase().includes(q) || String(x.by).toLowerCase().includes(q));
      if (b.u === 1) L = L.filter(x => x.u); else if (b.u === 0) L = L.filter(x => !x.u);
      if (b.sort === "top") L = L.slice().sort((a, c) => (c.lk * 3 + c.cl) - (a.lk * 3 + a.cl));
      else if (b.sort === "plays") L = L.slice().sort((a, c) => c.pl - a.pl);
      else L = L.slice().sort((a, c) => c.ts - a.ts);
      return R(200, { list: L.slice(0, 60) });
    }
    if (p === "/api/pk/lbsync") {
      // after signing in, the game uploads all your saved best times at once
      if (this.limited("b" + ip, 90)) return R(429, { error: "Slow down a little." });
      const me = await this.me(b, auth);
      if (!me) return R(401, { error: "Sign in to put your times on the boards." });
      if (await this.banOf(me)) return R(403, { error: "You are banned." });
      if (this.limited("bz" + me, 4)) return R(429, { error: "Slow down a little." });
      const n = String(b.n || me).replace(/[\u0000-\u001f<>&"]/g, "").trim().slice(0, 16) || me;
      const T = Array.isArray(b.times) ? b.times.slice(0, 150) : [];
      let up = 0;
      for (const x of T) {
        const k = String(x && x.lk || ""), t = Math.round(+(x && x.t));
        if (!/^[bu]:[^\u0000-\u001f<>]{1,30}$/.test(k) && !/^o:\w{1,20}$/.test(k)) continue;
        if (!(t >= 1500 && t < 36e5)) continue;
        const L = (await S.get("lb:" + k)) || [], i = L.findIndex(q => q.u === me);
        if (i >= 0 && L[i].t <= t) continue;
        if (i >= 0) L.splice(i, 1);
        L.push({ u: me, n, t, at: Date.now() }); L.sort((a, c) => a.t - c.t || a.at - c.at); if (L.length > 100) L.length = 100;
        await S.put("lb:" + k, L); up++;
      }
      return R(200, { ok: 1, up });
    }
    if (p === "/api/pk/lb") {
      // leaderboards for built-in (b:/u:) and online (o:) parkour levels (lk). Send t (ms) to post your time.
      if (this.limited("b" + ip, 90)) return R(429, { error: "Slow down a little." });
      const k = String(b.lk || "");
      if (!/^[bu]:[^\u0000-\u001f<>]{1,30}$/.test(k) && !/^o:\w{1,20}$/.test(k)) return R(400, { error: "Pick a level." });
      const L = (await S.get("lb:" + k)) || [];
      const me = await this.me(b, auth);
      if (b.t !== undefined && b.t !== null) {
        if (!me) return R(401, { error: "Sign in to put your time on the board." });
        if (await this.banOf(me)) return R(403, { error: "You are banned." });
        if (this.limited("bs" + me, 30)) return R(429, { error: "Slow down a little." });
        const t = Math.round(+b.t);
        if (!(t >= 1500 && t < 36e5)) return R(400, { error: "That time does not look right." });
        const n = String(b.n || me).replace(/[\u0000-\u001f<>&"]/g, "").trim().slice(0, 16) || me;
        const i = L.findIndex(x => x.u === me);
        if (i < 0 || t < L[i].t || (t === L[i].t && n !== L[i].n)) {
          if (i >= 0) L.splice(i, 1);
          L.push({ u: me, n, t, at: Date.now() }); L.sort((a, c) => a.t - c.t || a.at - c.at); if (L.length > 100) L.length = 100;
          await S.put("lb:" + k, L);
        }
      }
      const r = me ? L.findIndex(x => x.u === me) : -1;
      return R(200, { list: L.slice(0, 20).map(x => ({ u: x.u, n: x.n, t: x.t })), me: r >= 0 ? { rank: r + 1, t: L[r].t } : null, total: L.length });
    }
    if (p === "/api/pk/get") {
      if (this.limited("g" + ip, 60)) return R(429, { error: "Slow down a little." });
      const lv = await S.get("pk:" + String(b.id || "").slice(0, 20));
      if (!lv) return R(404, { error: "That level is gone." });
      const L = await idx(), e = L.find(x => x.id === lv.id); if (e) { e.pl++; await S.put("pki", L); }
      return R(200, { lv: { id: lv.id, n: lv.n, m: lv.m, by: lv.by, u: lv.u ? 1 : 0 } });
    }
    if (p === "/api/pk/clear" || p === "/api/pk/like") {
      if (this.limited("c" + ip, 30)) return R(429, { error: "Slow down a little." });
      const id = String(b.id || "").slice(0, 20), L = await idx(), e = L.find(x => x.id === id);
      if (!e) return R(404, { error: "That level is gone." });
      if (p === "/api/pk/clear") e.cl++; else { const k = "pkl:" + id + ":" + String(b.who || ip).slice(0, 40); if (await S.get(k)) return R(200, { ok: 1, lk: e.lk }); await S.put(k, 1); e.lk++; }
      await S.put("pki", L); return R(200, { ok: 1, lk: e.lk });
    }
    if (p === "/api/pk/pub") {
      if (this.limited("u" + ip, 6)) return R(429, { error: "Too many uploads. Wait a minute." });
      const bm = /^Bearer (\w{20,80})$/.exec(auth || "");
      const me = await this.who(bm ? Object.assign({}, b, { tok: bm[1] }) : b);
      if (!me) return R(401, { error: "Sign in to publish levels." });
      const lv = b.lv || {}, n = String(lv.n || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 24) || "My level";
      const m = Array.isArray(lv.m) ? lv.m.slice(0, 40).map(r => String(r).slice(0, 150)) : [];
      const ult = !!lv.u;
      if (m.length < 3 || m.some(r => !(ult ? /^[.#=~J><^vLSCGMVBTRXDKEFZUOWHYNQAP]*$/ : /^[.#=~J><^vLSCGMV]*$/).test(r))) return R(400, { error: "That level has something wrong in it." });
      const all = m.join(""); if ((all.match(/S/g) || []).length !== 1 || !all.includes("G")) return R(400, { error: "A level needs one start (S) and a goal (G)." });
      let L = await idx(); const mine = L.filter(x => x.byl === me);
      const pp = await S.get("p:" + me);
      const old = lv.id && mine.find(x => x.id === lv.id);
      if (!old && mine.length >= 30) return R(400, { error: "You can have 30 levels online. Delete one first." });
      const id = old ? old.id : "pk" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const by = pp ? (pp.ig || pp.name) : me;
      await S.put("pk:" + id, { id, n, m, by, byl: me, ts: Date.now(), u: ult ? 1 : 0 });
      if (old) Object.assign(old, { n, by, w: Math.max(...m.map(r => r.length)), h: m.length, ts: Date.now(), u: ult ? 1 : 0 });
      else L.push({ id, n, by, byl: me, w: Math.max(...m.map(r => r.length)), h: m.length, ts: Date.now(), pl: 0, cl: 0, lk: 0, u: ult ? 1 : 0 });
      if (L.length > 600) L = L.sort((a, c) => (c.lk * 3 + c.cl + c.ts / 1e10) - (a.lk * 3 + a.cl + a.ts / 1e10)).slice(0, 600);
      await S.put("pki", L);
      return R(200, { ok: 1, id });
    }
    if (p === "/api/pk/del") {
      const bm = /^Bearer (\w{20,80})$/.exec(auth || "");
      const me = await this.who(bm ? Object.assign({}, b, { tok: bm[1] }) : b);
      const id = String(b.id || "").slice(0, 20), L = await idx(), e = L.find(x => x.id === id);
      if (!me || !e || e.byl !== me) return R(403, { error: "That is not your level." });
      await S.put("pki", L.filter(x => x.id !== id)); await S.delete("pk:" + id); return R(200, { ok: 1 });
    }
    return R(404, { error: "Not found" });
  }
  /* ---------- Y23: Ball Blocks 2D SMPs ---------- */
  async smpCfg(id) { const m = await this.ctx.storage.get("smp:" + id); return m ? Object.assign({}, m.cfg, { owner: m.owner, id }) : null; }
  async smpSet(id, ln, cfg) { const m = await this.ctx.storage.get("smp:" + id); if (!m || m.owner !== ln) return false; m.cfg = smpClean(cfg); await this.ctx.storage.put("smp:" + id, m); return true; }
  async smpCount(id, c) { this.smpC = this.smpC || new Map(); this.smpC.set(id, Math.max(0, c | 0)); }
  async smp(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body }), now = Date.now(), C = this.smpC || (this.smpC = new Map());
    const pubView = m => ({ id: m.id, name: m.cfg.name, desc: m.cfg.desc, owner: m.on || m.owner, mode: m.cfg.mode, pub: m.cfg.pub, c: C.get(m.id) || 0 });
    if (p === "/api/smp/list") {
      if (this.limited("s" + ip, 60)) return R(429, { error: "Slow down a little." });
      const ids = (await S.get("smpi")) || [], out = [];
      for (const id of ids) { const m = await S.get("smp:" + id); if (m && m.cfg.pub) out.push(pubView(m)); if (out.length >= 200) break; }
      out.sort((a, b) => b.c - a.c);
      return R(200, { list: out, pubC: [1, 2, 3].map(n => C.get("pub" + n) || 0) });
    }
    if (p === "/api/smp/get") { const id = String(b.id || "").toLowerCase(); const m = BB_ID.test(id) && await S.get("smp:" + id); if (!m) return R(404, { error: "No SMP with that code." }); return R(200, { smp: pubView(m), cfg: m.cfg }); }
    const me = await this.me(b, auth);
    if (!me) return R(401, { error: "Sign in (or publish your profile) first." });
    if (await this.banOf(me)) return R(403, { error: "You are banned." });
    if (p === "/api/smp/mine") {
      const mine = (await S.get("smpo:" + me)) || [], L = [];
      for (const id of mine) { const m = await S.get("smp:" + id); if (m) L.push(Object.assign(pubView(m), { cfg: m.cfg })); }
      return R(200, { list: L, earn: (await S.get("smpe:" + me)) || 0 });
    }
    if (p === "/api/smp/create") {
      if (this.limited("sc" + ip, 6)) return R(429, { error: "Slow down a little." });
      const mine = (await S.get("smpo:" + me)) || [];
      if (mine.length >= 3) return R(400, { error: "You can have up to 3 SMPs." });
      let id = ""; for (let i = 0; i < 20 && !id; i++) { const t = Array.from({ length: 6 }, () => "abcdefghjkmnpqrstuvwxyz23456789"[Math.floor(Math.random() * 31)]).join(""); if (!(await S.get("smp:" + t))) id = t; }
      if (!id) return R(500, { error: "Try again." });
      const u = await S.get("u:" + me), pp = await S.get("p:" + me);
      const m = { id, owner: me, on: (u && u.name) || (pp && pp.name) || me, t: now, cfg: smpClean(Object.assign({ name: String(b.name || "") || "My SMP" }, b.cfg || {})) };
      const ids = (await S.get("smpi")) || []; ids.unshift(id); mine.push(id);
      await S.put({ ["smp:" + id]: m, smpi: ids.slice(0, 2000), ["smpo:" + me]: mine });
      return R(200, { smp: pubView(m), cfg: m.cfg });
    }
    const id = String(b.id || "").toLowerCase(), m = BB_ID.test(id) && await S.get("smp:" + id);
    if (p === "/api/smp/claim") {
      const e = Math.max(0, +(await S.get("smpe:" + me)) || 0); if (!e) return R(200, { coins: 0 });
      const inv = await S.get("inv:" + me); if (inv) { inv.cr = Math.max(0, +inv.cr || 0) + e; await S.put("inv:" + me, inv); }
      await S.put("smpe:" + me, 0);
      return R(200, { coins: e });
    }
    if (!m) return R(404, { error: "No SMP with that code." });
    if (p === "/api/smp/save") {
      if (m.owner !== me) return R(403, { error: "Only the owner can change this SMP." });
      m.cfg = smpClean(b.cfg); await S.put("smp:" + id, m);
      try { await this.env.BFW.get(this.env.BFW.idFromName("bb-" + id)).reload(); } catch (e) {}
      return R(200, { cfg: m.cfg });
    }
    if (p === "/api/smp/del") {
      if (m.owner !== me) return R(403, { error: "Only the owner can delete this SMP." });
      const ids = ((await S.get("smpi")) || []).filter(x => x !== id), mine = ((await S.get("smpo:" + me)) || []).filter(x => x !== id);
      await S.put({ smpi: ids, ["smpo:" + me]: mine }); await S.delete("smp:" + id);
      try { await this.env.BFW.get(this.env.BFW.idFromName("bb-" + id)).wipe(); } catch (e) {}
      return R(200, { ok: 1 });
    }
    if (p === "/api/smp/pay") {
      // buying a shop item priced in Ball Clash coins: the coins go to the owner. The server checks the buyer really had them.
      if (this.limited("sp" + ip, 30)) return R(429, { error: "Slow down a little." });
      const it = (m.cfg.shop || [])[b.i | 0];
      if (!it || it.cur !== "bc") return R(400, { error: "That item is not sold for Ball Clash coins." });
      const price = it.p;
      if (m.owner === me) return R(200, { ok: 1, it: it.it, n: it.n, free: 1 });
      const inv = await S.get("inv:" + me);
      if (!inv || now - inv.t > 2 * 36e5) return R(400, { error: "Play the main game for a moment first (your coins have not been checked yet)." });
      if (inv.c < price) return R(400, { error: "You do not have enough Ball Clash coins." });
      const day = Math.floor(now / 864e5), dk = "smpd:" + me + ":" + day, spent = (await S.get(dk)) || 0;
      if (spent + price > 1000000) return R(400, { error: "You can spend up to 1,000,000 coins a day in SMPs." });
      inv.c -= price;
      const ek = "smpe:" + m.owner, e = Math.max(0, +(await S.get(ek)) || 0);
      await S.put({ ["inv:" + me]: inv, [dk]: spent + price, [ek]: Math.min(1e10, e + price) });
      return R(200, { ok: 1, it: it.it, n: it.n });
    }
    return R(404, { error: "Not found" });
  }
  /* ---------- Y28: Elemental Merge custom elements, merges and the online element shop ---------- */
  async elIdx() { const S = this.ctx.storage, n = (await S.get("elpn")) || 0, out = []; for (let i = 0; i < n; i++) { const pg = await S.get("elp:" + i); if (pg) out.push(...pg); } return out; }
  async elIdxSave(L) { const S = this.ctx.storage, old = (await S.get("elpn")) || 0, puts = {}, n = Math.ceil(L.length / 150); for (let i = 0; i < n; i++) puts["elp:" + i] = L.slice(i * 150, i * 150 + 150); puts.elpn = n; await S.put(puts); for (let i = n; i < old; i++) await S.delete("elp:" + i); }
  async elem(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body }), now = Date.now(), day = Math.floor(now / 864e5);
    const BUILT = ["fire", "water", "ice", "wind", "earth", "lightning", "light", "dark"];
    const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const entry = r => ({ id: r.id, k: r.k, n: r.n, e: r.e, col: r.col, by: r.by, bn: r.bn, p: r.p, s: r.s || 0, t: r.t, a: r.a || "", b: r.b || "", ok: r.ok ? 1 : 0 });
    const full = r => Object.assign(entry(r), { def: r.def, need: r.need || [], yes: r.yes || [], no: r.no || [] });
    const sigKey = d => "els:" + d.b.map(x => x.t).join(",").slice(0, 300);
    if (p === "/api/el/list") {
      if (this.limited("el" + ip, 60)) return R(429, { error: "Slow down a little." });
      const q = norm(b.q).slice(0, 30), k = b.k === "m" || b.k === "e" ? b.k : "";
      let L = (await this.elIdx()).filter(x => x.ok && (!k || x.k === k) && (!q || norm(x.n).includes(q) || norm(x.bn).includes(q) || x.by.includes(q)));
      if (b.sort === "top") L.sort((x, y) => y.s - x.s || y.t - x.t); else L.sort((x, y) => y.t - x.t);
      const pg = Math.max(0, b.pg | 0), page = L.slice(pg * 24, pg * 24 + 24);
      const m = page.length ? await S.get(page.map(x => "el:" + x.id)) : new Map();
      return R(200, { total: L.length, pg, list: page.map(x => { const r = m.get("el:" + x.id); return r ? full(r) : null; }).filter(Boolean) });
    }
    if (p === "/api/el/get") {
      const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String).filter(x => /^e[a-z0-9]{9}$/.test(x)))].slice(0, 120);
      const m = ids.length ? await S.get(ids.map(x => "el:" + x)) : new Map(), out = [], gone = [];
      for (const id of ids) { const r = m.get("el:" + id); if (r) out.push(full(r)); else gone.push(id); }
      return R(200, { list: out, gone });
    }
    const me = await this.me(b, auth);
    if (!me) return R(401, { error: "Sign in to use the element shop." });
    const adm = typeof b.ap === "string" && b.ap.length > 0 && b.ap.length < 200 && hex(await crypto.subtle.digest("SHA-256", enc.encode("ballclash|" + b.ap))) === ADMIN_HASH;
    if (!adm && await this.banOf(me)) return R(403, { error: "You are banned." });
    const ownK = "elo:" + me, own = (await S.get(ownK)) || [];
    if (p === "/api/el/mine") {
      const L = (await this.elIdx()).filter(x => x.by === me), m = L.length ? await S.get(L.map(x => "el:" + x.id)) : new Map();
      return R(200, { pub: L.map(x => m.get("el:" + x.id)).filter(Boolean).map(full), own, earn: (await S.get("ele:" + me)) || 0 });
    }
    if (p === "/api/el/claim") {
      const e = Math.max(0, +(await S.get("ele:" + me)) || 0); if (!e) return R(200, { coins: 0 });
      const inv = await S.get("inv:" + me); if (inv) { inv.cr = Math.max(0, +inv.cr || 0) + e; await S.put("inv:" + me, inv); }
      await S.put("ele:" + me, 0);
      return R(200, { coins: e });
    }
    if (p === "/api/el/pub") {
      if (this.limited("ep" + ip, 10)) return R(429, { error: "Slow down a little." });
      const dk = "eld:" + me + ":" + day, done = (await S.get(dk)) || 0;
      if (done >= 20) return R(400, { error: "You can make up to 20 elements and merges a day." });
      const L = await this.elIdx();
      if (L.filter(x => x.by === me).length >= 60) return R(400, { error: "You have 60 elements and merges already. Delete one first." });
      if (L.length >= 6000) return R(400, { error: "The element shop is full right now." });
      const k = b.k === "m" ? "m" : "e", def = elDef(b.def);
      if (!def) return R(400, { error: "That ability can't be used. Make an active (not passive) ability in the Ability maker." });
      const n = String(b.n || def.n || "").replace(/[<>&"'\\\u0000-\u001f]/g, "").trim().slice(0, 20);
      if (n.length < 2) return R(400, { error: "Give it a name (2 to 20 letters)." });
      if (badWord(n)) return R(400, { error: "Pick a different name." });
      if (BUILT.includes(norm(n)) || L.some(x => norm(x.n) === norm(n))) return R(400, { error: "That name is already used. Pick another one." });
      const bucket = (await S.get(sigKey(def))) || [];
      for (const o of bucket) if (elSim(def, o.d)) { const x = L.find(y => y.id === o.id); return R(400, { error: "Too similar to \"" + (x ? x.n : "another element") + "\"" + (x ? " by " + x.bn : "") + ". Change what it does a bit more." }); }
      const rec = { k, n, e: String(b.e || "").replace(/[<>&"'\\]/g, "").slice(0, 8) || (k === "m" ? "⚗" : "✦"), col: /^#[0-9a-f]{6}$/i.test(b.col) ? b.col : def.col, p: Math.max(0, Math.min(100000, Math.floor(+b.p || 0))), by: me, t: now, s: 0, ok: 1 };
      const u = await S.get("u:" + me), pp = await S.get("p:" + me); rec.bn = (u && u.name) || (pp && pp.name) || me;
      if (k === "m") {
        const par = [String(b.a || ""), String(b.b || "")], recs = {};
        for (const x of par) {
          if (/^b:[a-z]+$/.test(x) && BUILT.includes(x.slice(2))) continue;
          if (!/^e[a-z0-9]{9}$/.test(x)) return R(400, { error: "Pick two elements." });
          const r = await S.get("el:" + x); if (!r || r.k !== "e") return R(400, { error: "One of those elements is gone." });
          if (r.by !== me && !own.includes(x)) return R(400, { error: "You need to own both elements." });
          recs[x] = r;
        }
        if (!Object.keys(recs).length) return R(400, { error: "At least one of the two elements must be a custom element." });
        const [a, c] = par.slice().sort();
        if (L.some(x => x.k === "m" && x.a === a && x.b === c && x.by === me)) return R(400, { error: "You already made a merge of those two." });
        const need = [...new Set(Object.values(recs).map(r => r.by).filter(x => x !== me))];
        const F = await this.fget(me);
        for (const c2 of need) if (!F.fr.includes(c2)) return R(403, { error: "You must be friends with " + c2 + " (who made that element) to merge with it." });
        Object.assign(rec, { a, b: c, need, yes: [], no: [], ok: need.length ? 0 : 1 });
      }
      let id = ""; for (let i = 0; i < 20 && !id; i++) { const t = "e" + Array.from({ length: 9 }, () => "abcdefghijkmnpqrstuvwxyz23456789"[Math.floor(Math.random() * 32)]).join(""); if (!(await S.get("el:" + t))) id = t; }
      if (!id) return R(500, { error: "Try again." });
      rec.id = id; def.id = "cu" + id.slice(1); def.n = n; def.col = rec.col; rec.def = def;
      L.unshift(entry(rec)); bucket.push({ id, d: { cd: def.cd, b: def.b } });
      own.push(id);
      await S.put({ ["el:" + id]: rec, [sigKey(def)]: bucket.slice(-400), [ownK]: own.slice(-200), [dk]: done + 1 });
      await this.elIdxSave(L);
      return R(200, { el: full(rec) });
    }
    const id = String(b.id || ""), rec = /^e[a-z0-9]{9}$/.test(id) && await S.get("el:" + id);
    if (!rec) return R(404, { error: "That element is gone." });
    if (p === "/api/el/req") {
      if (rec.by !== me) return R(403, { error: "Only the maker can ask." });
      if (rec.ok) return R(200, { ok: 1, msg: "This merge already works." });
      const dk = "elq:" + me + ":" + day, done = (await S.get(dk)) || 0;
      if (done >= 5) return R(400, { error: "You can send up to 5 merge requests a day." });
      const F = await this.fget(me), push = [], puts = {}, pp = await S.get("p:" + me);
      const parName = async x => x.startsWith("b:") ? x.slice(2).replace(/^./, c => c.toUpperCase()) : ((await S.get("el:" + x)) || { n: "?" }).n;
      const an = await parName(rec.a), bn = await parName(rec.b);
      let sent = 0;
      for (const c of rec.need) {
        if ((rec.yes || []).includes(c)) continue;
        if (!F.fr.includes(c)) continue;
        const key = "dm:" + [me, c].sort().join(":"), G = await this.fget(c);
        const msg = { id: newId(), f: me, fu: pp ? pp.name : me, fi: pp ? pp.ig : "", to: c, m: "⚗ Merge request: " + rec.n + " (" + an + " + " + bn + ")", emq: { id: rec.id, n: rec.n, an, bn }, ts: now };
        const list = ((await S.get(key)) || []).concat(msg).slice(-CHAT_KEEP);
        G.un[me] = Math.min(99, (G.un[me] || 0) + 1);
        puts[key] = list; puts["f:" + c] = G; push.push([c, Object.assign({ t: "dm" }, msg)]); sent++;
      }
      if (!sent) return R(400, { error: "There is nobody to ask (you must still be friends with the element's maker)." });
      rec.no = []; rec.reqT = now; puts["el:" + id] = rec; puts[dk] = done + 1;
      await S.put(puts);
      return R(200, { ok: 1, sent, push });
    }
    if (p === "/api/el/ans") {
      if (!(rec.need || []).includes(me)) return R(403, { error: "This request is not for you." });
      if (rec.ok) return R(200, { ok: 1, msg: "This merge already works." });
      rec.yes = (rec.yes || []).filter(x => x !== me); rec.no = (rec.no || []).filter(x => x !== me);
      (b.yes ? rec.yes : rec.no).push(me);
      rec.ok = rec.need.every(x => rec.yes.includes(x)) ? 1 : 0;
      const puts = { ["el:" + id]: rec }, push = [];
      if (rec.ok) { const L = await this.elIdx(), e = L.find(x => x.id === id); if (e) e.ok = 1; await this.elIdxSave(L); }
      const key = "dm:" + [me, rec.by].sort().join(":"), G = await this.fget(rec.by), pp = await S.get("p:" + me);
      const msg = { id: newId(), f: me, fu: pp ? pp.name : me, fi: pp ? pp.ig : "", to: rec.by, m: b.yes ? "✅ I said yes to your merge " + rec.n + (rec.ok ? ". It works now!" : ".") : "❌ I said no to your merge " + rec.n + ".", ts: now };
      puts[key] = ((await S.get(key)) || []).concat(msg).slice(-CHAT_KEEP); G.un[me] = Math.min(99, (G.un[me] || 0) + 1); puts["f:" + rec.by] = G;
      push.push([rec.by, Object.assign({ t: "dm" }, msg)]);
      await S.put(puts);
      return R(200, { ok: rec.ok, push });
    }
    if (p === "/api/el/buy") {
      if (this.limited("eb" + ip, 30)) return R(429, { error: "Slow down a little." });
      if (!rec.ok) return R(400, { error: "That merge is not working yet." });
      if (rec.by === me || own.includes(id)) return R(200, { ok: 1, free: 1, el: full(rec) });
      if (rec.k === "m") for (const x of [rec.a, rec.b]) if (!x.startsWith("b:") && !own.includes(x)) { const r = await S.get("el:" + x); if (!r || r.by !== me) return R(400, { error: "Get both of its elements first." }); }
      if (own.length >= 200) return R(400, { error: "You own 200 shop elements already." });
      const puts = {};
      if (rec.p > 0) {
        const inv = await S.get("inv:" + me);
        if (!inv || now - inv.t > 2 * 36e5) return R(400, { error: "Play the main game for a moment first (your coins have not been checked yet)." });
        if (inv.c < rec.p) return R(400, { error: "You do not have enough Ball Clash coins." });
        const bk = "elb:" + me + ":" + day, spent = (await S.get(bk)) || 0;
        if (spent + rec.p > 1000000) return R(400, { error: "You can spend up to 1,000,000 coins a day in the element shop." });
        inv.c -= rec.p; const ek = "ele:" + rec.by, e = Math.max(0, +(await S.get(ek)) || 0);
        Object.assign(puts, { ["inv:" + me]: inv, [bk]: spent + rec.p, [ek]: Math.min(1e10, e + rec.p) });
      }
      own.push(id); rec.s = (rec.s || 0) + 1; puts[ownK] = own; puts["el:" + id] = rec;
      await S.put(puts);
      const L = await this.elIdx(), e = L.find(x => x.id === id); if (e) { e.s = rec.s; await this.elIdxSave(L); }
      return R(200, { ok: 1, el: full(rec) });
    }
    if (p === "/api/el/del") {
      if (rec.by !== me && !adm) return R(403, { error: "Only the maker (or an admin) can delete this." });
      let L = await this.elIdx(); const gone = [id];
      if (rec.k === "e") for (const x of L) if (x.k === "m" && (x.a === id || x.b === id)) gone.push(x.id);
      for (const g of gone) { const r = g === id ? rec : await S.get("el:" + g); if (r && r.def) { const sk = sigKey(r.def), bk = ((await S.get(sk)) || []).filter(o => o.id !== g); if (bk.length) await S.put(sk, bk); else await S.delete(sk); } await S.delete("el:" + g); }
      L = L.filter(x => !gone.includes(x.id)); await this.elIdxSave(L);
      return R(200, { ok: 1, gone });
    }
    return R(404, { error: "Not found" });
  }
  async api(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body });
    if (p.startsWith("/api/fr/") || p.startsWith("/api/dm/") || p.startsWith("/api/gc/") || p.startsWith("/api/cp/") || p === "/api/emo/set" || p === "/api/img/get") { if (!/\/(get|list)$/.test(p) && await this.banOf(await this.me(b, auth))) return R(403, { error: "You are banned." }); return this.friends(p, b, auth, ip); }
    if (p.startsWith("/api/ac/")) return this.anticheat(p, b, auth, ip);
    if (p.startsWith("/api/smp/")) return this.smp(p, b, auth, ip);
    if (p.startsWith("/api/el/")) return this.elem(p, b, auth, ip);
    if (p.startsWith("/api/pk/")) { if (p === "/api/pk/pub" && await this.banOf(await this.me(b, auth))) return R(403, { error: "You are banned." }); return this.parkour(p, b, auth, ip); }
    if (p === "/api/rename") {
      // change an account name (online accounts and device accounts). Friends, chats and levels move with it.
      if (this.limited("r" + ip, 10)) return R(429, { error: "Too many tries. Wait a minute." });
      const bm = /^Bearer (\w{20,80})$/.exec(auth || "");
      const me = await this.who(bm ? Object.assign({}, b, { tok: bm[1] }) : b);
      if (!me) return R(401, { error: "Please sign in again" });
      if (!validName(b.nu)) return R(400, { error: "Account name: 3 to 16 letters, numbers or _" });
      const nl = b.nu.toLowerCase();
      if (nl !== me && ((await S.get("u:" + nl)) || (await S.get("k:" + nl)))) return R(409, { error: "That account name is taken. Pick another one." });
      await this.moveAcct(me, nl, b.nu);
      return R(200, { ok: 1, name: b.nu });
    }
    if (p === "/api/pub") {
      // accounts that live on players' devices publish their public profile here. The first device to
      // publish a name claims it with a secret made from that account's password (the same on every device).
      if (this.limited("p" + ip, 40)) return R(429, { error: "Too many updates. Wait a minute." });
      if (!validName(b.u)) return R(400, { error: "Bad name" });
      if (typeof b.k !== "string" || b.k.length < 20 || b.k.length > 128) return R(400, { error: "Bad key" });
      const ln = b.u.toLowerCase();
      if (await S.get("u:" + ln)) return R(409, { error: "That name belongs to an online account" });
      const kh = hex(await crypto.subtle.digest("SHA-256", enc.encode("bcpub|" + b.k)));
      const old = await S.get("k:" + ln);
      if (old && old !== kh) return R(403, { error: "That profile belongs to someone else" });
      const u = { name: b.u, save: { prof: { t: b.t, d: typeof b.d === "string" ? b.d : "", bg: b.bg | 0 } }, cfg: Object.assign({}, b.cfg && typeof b.cfg === "object" ? b.cfg : {}, { name: typeof b.ig === "string" ? b.ig : "" }) };
      const prev = await S.get("p:" + ln), pp = pubProf(u);
      if (prev && prev.ig && prev.ig.toLowerCase() !== pp.ig.toLowerCase()) await S.delete("n:" + prev.ig.toLowerCase() + ":" + ln);
      const put = { ...profKeys(ln, u), ["k:" + ln]: kh };
      if (typeof b.dv === "string" && /^s[a-z0-9]{8,14}$/.test(b.dv)) put["dv:" + ln] = b.dv;
      await S.put(put);
      const ban = await this.banOf(ln);
      return R(200, ban ? { ok: true, ban } : { ok: true });
    }
    if (p === "/api/emo/get") {
      // Y20: emojis players drew in the Art Studio, so everyone in a chat can see them
      if (this.limited("eg" + ip, 120)) return R(429, { error: "Slow down" });
      const L = [...new Set((Array.isArray(b.ls) ? b.ls : []).map(x => String(x).toLowerCase()).filter(validName))].slice(0, 40);
      const m = L.length ? await S.get(L.map(x => "emo:" + x)) : new Map(), emo = {};
      for (const [k, v] of m) if (Array.isArray(v)) emo[k.slice(4)] = v;
      return R(200, { emo });
    }
    if (p === "/api/art/list" || p === "/api/art/get" || p === "/api/art/add" || p === "/api/art/del") {
      // Y18: animations and special effects made by admins in the Art Studio; any player can buy them
      const ix = (await S.get("artix")) || [];
      if (p === "/api/art/list") { if (this.limited("al" + ip, 60)) return R(429, { error: "Slow down" }); const th = ix.length ? await S.get(ix.map(x => "artth:" + x.id)) : new Map(); return R(200, { list: ix.map(x => Object.assign({}, x, { th: th.get("artth:" + x.id) || "" })) }); }
      if (p === "/api/art/get") {
        if (this.limited("ag" + ip, 120)) return R(429, { error: "Slow down" });
        const id = String(b.id || ""); if (!/^[a-z0-9]{4,20}$/.test(id)) return R(400, { error: "Bad id" });
        const a = await S.get("art:" + id); return a ? R(200, { a }) : R(404, { error: "Not found" });
      }
      if (this.limited("aa" + ip, 20)) return R(429, { error: "Too many changes. Wait a minute." });
      if (typeof b.pw !== "string" || b.pw.length > 200) return R(403, { error: "Admins only" });
      const h = hex(await crypto.subtle.digest("SHA-256", enc.encode("ballclash|" + b.pw)));
      if (h !== ADMIN_HASH) return R(403, { error: "Admins only" });
      if (p === "/api/art/del") {
        const id = String(b.id || ""); await S.delete(["art:" + id, "artth:" + id]); await S.put("artix", ix.filter(x => x.id !== id)); return R(200, { ok: 1 });
      }
      const k = b.k === "fx" ? "fx" : "anim";
      const fr = Array.isArray(b.fr) ? b.fr.slice(0, 8).map(x => cleanImg(x, 12000)).filter(Boolean) : [];
      if (!fr.length) return R(400, { error: "Draw at least one frame" });
      if (ix.length >= 60) return R(400, { error: "The shop is full (60). Remove something first." });
      const id = newId();
      const a = { id, k, n: cleanTxt(b.n, 24) || (k === "fx" ? "Effect" : "Animation"), p: Math.max(0, Math.min(1e6, b.p | 0)), fps: Math.max(1, Math.min(24, b.fps | 0 || 8)), fr, ts: Date.now() };
      await S.put({ ["art:" + id]: a, ["artth:" + id]: fr[0] });
      ix.push({ id, k, n: a.n, p: a.p });
      await S.put("artix", ix);
      return R(200, { ok: 1, id });
    }
    if (p === "/api/ann") {
      // admins only: the password is checked the same way the game checks it
      if (this.limited("a" + ip, 10)) return R(429, { error: "Too many announcements. Wait a minute." });
      if (typeof b.pw !== "string" || b.pw.length > 200) return R(403, { error: "Admins only" });
      const h = hex(await crypto.subtle.digest("SHA-256", enc.encode("ballclash|" + b.pw)));
      if (h !== ADMIN_HASH) return R(403, { error: "Admins only" });
      const m = String(b.m || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120);
      const n = String(b.n || "Admin").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 16) || "Admin";
      if (!m) return R(400, { error: "Type a message" });
      const a = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), ts: Date.now(), n, m };
      const list = ((await S.get("ann")) || []).filter(x => Date.now() - x.ts < 600000).concat(a).slice(-10);
      await S.put("ann", list);
      return R(200, { ok: true, a });
    }
    if (p === "/api/anns") {
      if (this.limited("q" + ip, 30)) return R(429, { error: "Slow down" });
      const since = +b.since || 0, now = Date.now();
      return R(200, { list: ((await S.get("ann")) || []).filter(x => x.ts > since && now - x.ts < 180000) });
    }
    if (p === "/api/search") {
      if (this.limited("s" + ip, 120)) return R(429, { error: "Too many searches. Wait a minute." });
      const q = String(b.q || "").replace(/[\u0000-\u001f]/g, "").trim().toLowerCase().slice(0, 16);
      if (!q) return R(400, { error: "Type a name" });
      await this.buildIndex();
      const out = new Map();
      if (/^[a-z0-9_]+$/.test(q)) for (const [k, v] of await S.list({ prefix: "p:" + q, limit: 15 })) if (v && v.name) out.set(k.slice(2), v);
      if (out.size < 15) {
        const need = [];
        for (const [, ln] of await S.list({ prefix: "n:" + q, limit: 30 })) if (!out.has(ln) && !need.includes(ln)) need.push(ln);
        const got = need.length ? await S.get(need.slice(0, 15 - out.size).map(ln => "p:" + ln)) : new Map();
        for (const [k, v] of got) if (v && v.name) out.set(k.slice(2), v);
      }
      const list = [...out.entries()].slice(0, 15), lns = list.map(([ln]) => ln);
      const dvs = lns.length ? await S.get(lns.map(ln => "dv:" + ln)) : new Map(), bans = lns.length ? await S.get(lns.map(ln => "ban:" + ln)) : new Map(), fls = lns.length ? await S.get(lns.map(ln => "flag:" + ln)) : new Map();
      return R(200, { players: list.map(([ln, v]) => { const bn = bans.get("ban:" + ln); const fl = fls.get("flag:" + ln); return Object.assign({}, v, { fl: fl ? fl.why : [], dv: dvs.get("dv:" + ln) || "", bn: bn && !(bn.ac && !bn.v) && !(bn.d && Date.now() >= bn.ts + bn.d) ? (bn.ac ? 2 : bn.ob ? 3 : 1) : 0 }); }) });
    }
    if (p === "/api/signup" || p === "/api/login") {
      if (this.limited(ip)) return R(429, { error: "Too many tries. Wait a minute." });
      if (!validName(b.u)) return R(400, { error: "Username: 3 to 16 letters, numbers or _" });
      if (!validPw(b.p)) return R(400, { error: "Password needs at least 4 characters" });
      const ln = b.u.toLowerCase();
      let u = await S.get("u:" + ln);
      if (p === "/api/signup") {
        if (u || await S.get("k:" + ln)) return R(409, { error: "That username is taken" });
        const salt = hex(crypto.getRandomValues(new Uint8Array(12)));
        u = { name: b.u, salt, hash: await hashPw(b.p, salt), save: b.save && typeof b.save === "object" ? b.save : null, cfg: b.cfg && typeof b.cfg === "object" ? b.cfg : null, created: Date.now(), tok: [] };
      } else if (!u || u.hash !== await hashPw(b.p, u.salt)) return R(401, { error: "Wrong username or password" });
      const t = hex(crypto.getRandomValues(new Uint8Array(24)));
      u.tok = (u.tok || []).concat(t).slice(-8);
      await this.reindex(ln, u);
      await S.put({ ["u:" + ln]: u, ["t:" + t]: ln, ...profKeys(ln, u) });
      return R(200, { token: t, name: u.name, save: u.save, cfg: u.cfg });
    }
    const m = /^Bearer (\w{20,80})$/.exec(auth || "");
    const ln = m && await S.get("t:" + m[1]);
    const u = ln && await S.get("u:" + ln);
    if (!u || !(u.tok || []).includes(m[1])) return R(401, { error: "Please sign in again" });
    if (p === "/api/load") return R(200, { name: u.name, save: u.save, cfg: u.cfg });
    if (p === "/api/save") {
      if (b.save && typeof b.save === "object") u.save = b.save;
      if (b.cfg && typeof b.cfg === "object") u.cfg = b.cfg;
      await this.reindex(ln, u);
      await S.put({ ["u:" + ln]: u, ...profKeys(ln, u) });
      return R(200, { ok: true });
    }
    return R(404, { error: "Not found" });
  }
}

/* ---------------- Ball Fruit official servers ----------------
 * One Durable Object per world (sea + server number). Players send their own state a few times a second;
 * the server passes each message on to everyone else in that world, so no player has to be the host. */
const BFW_N = 4, BFW_MAX = 20, BFW_ID = /^p[a-z0-9]{4,12}$/;
export class BFWorld extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async count() { return this.ctx.getWebSockets().length; }
  bbe() { return this.bbE || (this.bbE = new BBEngine(this.ctx, this.env)); }
  isBB(ws) { const a = ws && ws.deserializeAttachment(); return !!(a && a.bb); }
  async reload() { return this.bbe().reload(); }
  async wipe() { return this.bbe().wipe(); }
  async alarm() { return this.bbe().alarm(); }
  async fetch(req) {
    if (new URL(req.url).pathname === "/bbw") return this.bbe().fetch(req);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    if (this.ctx.getWebSockets().length > BFW_MAX) {
      try { pair[1].send(JSON.stringify({ t: "full" })); pair[1].close(1000, "full"); } catch (e) {}
    } else {
      this.seq = (this.seq || 0) + 1; pair[1].serializeAttachment({ id: "", t: 0, n: 0, j: Date.now() * 100 + (this.seq % 100) });
      try { pair[1].send(JSON.stringify({ t: "hi", c: this.ctx.getWebSockets().length, mx: BFW_MAX })); } catch (e) {}
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws, raw) {
    if (this.isBB(ws)) return this.bbe().webSocketMessage(ws, raw);
    if (typeof raw !== "string" || raw.length > 16000) return;
    const a = ws.deserializeAttachment() || { id: "", t: 0, n: 0 }, now = Date.now();
    // flood protection: at most 30 messages per 2 seconds from one player
    if (now - a.t > 2000) { a.t = now; a.n = 0; }
    if (++a.n > 240) { ws.serializeAttachment(a); return; }
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== "object" || !["st", "fx", "say", "treq", "en", "edm", "ekill", "ehit", "php", "pkill", "px", "bt", "prj"].includes(m.t)) { ws.serializeAttachment(a); return; }
    const id = m.t === "st" ? m.id : m.from;
    if (typeof id !== "string" || !BFW_ID.test(id)) { ws.serializeAttachment(a); return; }
    let fresh = false;
    if (!a.id) { a.id = id; fresh = true; } else if (a.id !== id) { ws.serializeAttachment(a); return; } // nobody can speak as someone else
    ws.serializeAttachment(a);
    for (const o of this.ctx.getWebSockets()) if (o !== ws) { try { o.send(raw); } catch (e) {} }
    if (fresh) this.hostCheck(ws);
  }
  /* Y23: the server picks the host (the player who joined first). The host runs every enemy and boss of this world for everyone. */
  hostCheck(newWs, gone) {
    let best = null, bj = Infinity;
    for (const o of this.ctx.getWebSockets()) { if (o === gone) continue; const a = o.deserializeAttachment() || {}; if (a.id && (a.j || 0) < bj) { bj = a.j || 0; best = a.id; } }
    const raw = JSON.stringify({ t: "host", id: best || "" });
    if (best !== this.hostId) { this.hostId = best; for (const o of this.ctx.getWebSockets()) if (o !== gone) { try { o.send(raw); } catch (e) {} } }
    else if (newWs) { try { newWs.send(raw); } catch (e) {} }
  }
  bye(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.id) { const raw = JSON.stringify({ t: "bye", id: a.id }); for (const o of this.ctx.getWebSockets()) if (o !== ws) { try { o.send(raw); } catch (e) {} } }
    this.hostCheck(null, ws);
  }
  async webSocketClose(ws, code) { if (this.isBB(ws)) return this.bbe().webSocketClose(ws, code); this.bye(ws); try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  async webSocketError(ws) { if (this.isBB(ws)) return this.bbe().webSocketError(ws); this.bye(ws); }
}

/* ---------------- Ball Blocks 2D (Y23, rebuilt in Y25) ----------------
 * Worlds run inside the BFWorld Durable Object class (named "bb-<id>"), so no extra binding is needed.
 * A world has two dimensions (0 = overworld, 1 = Nether), each a W*H array of block ids, saved in 100 KB chunks.
 * Containers (chests, furnaces) are saved as "c:<d>:<x>:<y>". SMP money is "bal:<login>". */
const BB_ID = /^(pub[1-3]|[a-z0-9]{6})$/, BB_MAX = 16, BB_ITEMS = /^[a-z0-9_]{2,16}$/, BB_NW = 1024, BB_NH = 128;
/* Ball Blocks 2D world generator (the same code runs in the game and on the server) */
function bbHash(seed){return(x,y)=>{let h=(Math.imul(x,374761393)+Math.imul(y,668265263)+Math.imul(seed,1442695041))|0;h=Math.imul(h^(h>>>13),1274126177);h^=h>>>16;return (h>>>0)/4294967296}}
function bbGen(seed,W,H){W=W||256;H=H||96;seed=seed|0;const T=new Uint8Array(W*H),hs=bbHash(seed);
  const n1=x=>{const i=Math.floor(x),f=x-i,u=f*f*(3-2*f);return hs(i,0)*(1-u)+hs(i+1,0)*u};
  const n2=(x,y)=>{const i=Math.floor(x),j=Math.floor(y),fx=x-i,fy=y-j,ux=fx*fx*(3-2*fx),uy=fy*fy*(3-2*fy);return (hs(i,j)*(1-ux)+hs(i+1,j)*ux)*(1-uy)+(hs(i,j+1)*(1-ux)+hs(i+1,j+1)*ux)*uy};
  const SEA=Math.round(H*.52),BASE=Math.round(H*.4375),LO=Math.round(H*.1875),HI=Math.round(H*.6875),top=new Int16Array(W),set=(x,y,v)=>{if(x>=0&&y>=0&&x<W&&y<H)T[y*W+x]=v},get=(x,y)=>x>=0&&y>=0&&x<W&&y<H?T[y*W+x]:4;
  for(let x=0;x<W;x++)top[x]=Math.max(LO,Math.min(HI,Math.round(BASE+(n1(x/38)-.5)*30+(n1(x/11+100)-.5)*8+(n1(x/160+300)-.5)*20)));
  for(let x=0;x<W;x++){const s=top[x],dd=4+(hs(x,7)*2|0);for(let y=s;y<H;y++){const d=y-s;let v=d===0?(s<LO+10?19:(s>=SEA-1?7:1)):d<dd?(s>=SEA-1?7:2):3;
      if(d>5&&y<H-3&&n2(x/9,y/6)>.7)v=0;
      if(v===3){const r=hs(x,y*3+11);if(y>H-16&&r<.014)v=12;else if(y>H-34&&r<.03)v=11;else if(d>10&&r<.055)v=10;else if(r<.095)v=9;else if(y>H-7&&n2(x/5+50,y/3)>.78)v=38}
      if(y>=H-2||(y===H-3&&hs(x,y)<.5))v=4;set(x,y,v)}
    if(s>SEA)for(let y=SEA;y<s;y++)set(x,y,8)}
  let last=-9;for(let x=3;x<W-3;x++){const s=top[x];if(get(x,s)!==1||x-last<5||hs(x,99)>.16)continue;last=x;const h=4+(hs(x,98)*3|0);for(let k=1;k<=h;k++)set(x,s-k,5);const ty=s-h;
    for(let dy=-2;dy<=1;dy++)for(let dx=-2;dx<=2;dx++){if(Math.abs(dx)+Math.abs(dy)>3)continue;if(get(x+dx,ty+dy)===0)set(x+dx,ty+dy,6)}}
  for(let x=0;x<W;x++){const s=top[x];if(get(x,s)===1&&get(x,s-1)===0){const r=hs(x,55);if(r<.16)set(x,s-1,22);else if(r<.22)set(x,s-1,21)}}
  /* ---------- structures ---------- */
  const used=new Uint8Array(W),free=(a,b)=>{for(let x=Math.max(0,a);x<=Math.min(W-1,b);x++)if(used[x])return false;return true},take=(a,b)=>{for(let x=Math.max(0,a);x<=Math.min(W-1,b);x++)used[x]=1};
  for(let x=(W>>1)-9;x<=(W>>1)+9;x++)used[x]=1;
  const flat=(x,w)=>{let lo=999,hi=0;for(let i=0;i<w;i++){const t=top[x+i];if(t<lo)lo=t;if(t>hi)hi=t;const v=get(x+i,t);if(v!==1&&v!==2&&v!==19)return -1}return hi-lo<=1?hi:-1};
  /* houses in little villages */
  for(let x=4;x<W-12;x++){if(hs(x,301)>.05||!free(x-1,x+7))continue;const g=flat(x,7);if(g<0||g>=SEA-1)continue;let n=0;
    for(let k=0;k<3;k++){const hx=x+k*10;if(hx>W-10||!free(hx-1,hx+7))break;const gg=flat(hx,7);if(gg<0||gg>=SEA-1)break;take(hx-1,hx+8);n++;
      for(let i=0;i<7;i++){for(let y=gg-6;y<gg;y++)set(hx+i,y,0);set(hx+i,gg,13);for(let y=gg+1;y<gg+3;y++)if(!get(hx+i,y))set(hx+i,y,2)}
      for(let y=gg-4;y<gg;y++){set(hx,y,5);set(hx+6,y,5)}set(hx,gg-1,41);set(hx,gg-2,0);set(hx+6,gg-3,14);
      for(let i=0;i<7;i++)set(hx+i,gg-5,15);for(let i=1;i<6;i++)set(hx+i,gg-6,15);for(let i=2;i<5;i++)set(hx+i,gg-7,15);
      set(hx+1,gg-1,18);set(hx+3,gg-4,20);if(hs(hx,302)<.7)set(hx+5,gg-1,31);if(hs(hx,303)<.4)set(hx+3,gg-1,43);if(hs(hx,304)<.35)set(hx+4,gg-1,40)}
    if(n)x+=n*10}
  /* ruined towers */
  for(let x=4;x<W-8;x++){if(hs(x,401)>.025||!free(x-1,x+5))continue;const g=flat(x,5);if(g<0||g>=SEA-1)continue;take(x-1,x+5);const h=10+(hs(x,402)*5|0);
    for(let i=0;i<5;i++){set(x+i,g,24);for(let y=g-h;y<g;y++){const edge=i===0||i===4,top2=y===g-h;if(edge||top2){if(hs(x+i,y)<(y<g-h+4?.55:.88))set(x+i,y,hs(x+i,y+9)<.35?30:24)}else set(x+i,y,0)}}
    for(let y=g-h+1;y<g;y++)set(x+2,y,27);set(x+1,g-1,0);set(x,g-1,0);set(x,g-2,0);set(x+3,g-h-1,31);set(x+3,g-1,16)}
  /* underground rooms with treasure */
  const rooms=Math.round(7*W/256);for(let k=0;k<rooms;k++){const x=6+Math.floor(hs(k,501)*(W-20)),tt=top[Math.min(W-1,x+4)],y=tt+14+Math.floor(hs(k,502)*Math.max(1,H-tt-26));if(y<10||y>H-8)continue;
    for(let i=0;i<11;i++)for(let j=0;j<7;j++){const xx=x+i,yy=y+j,edge=i===0||i===10||j===0||j===6;if(get(xx,yy)===4)continue;set(xx,yy,edge?(hs(xx,yy)<.35?30:17):0)}
    set(x+2,y+5,31);if(hs(k,503)<.6)set(x+8,y+5,31);set(x+5,y+1,0);for(let j=y;j>y-4&&j>0;j--)if(get(x+5,j)===3)set(x+5,j,0)}
  /* floating islands */
  const isl=Math.round(3*W/256);for(let k=0;k<isl;k++){const cx=20+Math.floor(hs(k,601)*(W-40)),cy=6+Math.floor(hs(k,602)*6);if(Math.abs(cx-(W>>1))<12)continue;const rw=4+(hs(k,603)*3|0);
    for(let i=-rw;i<=rw;i++){const d=rw-Math.abs(i);for(let j=0;j<=1+(d>>1);j++){set(cx+i,cy+j,j===0?1:(j>2?3:2))}}
    for(let t=1;t<=3;t++)set(cx-1,cy-t,5);for(let dy=-2;dy<=0;dy++)for(let dx=-2;dx<=2;dx++)if(Math.abs(dx)+Math.abs(dy)<3&&get(cx-1+dx,cy-4+dy)===0)set(cx-1+dx,cy-4+dy,6);set(cx+2,cy-1,31)}
  /* a ruined portal, so the Nether can be found */
  const rp=Math.round(2*W/256);for(let k=0;k<rp;k++){const x=10+Math.floor(hs(k,701)*(W-24));if(!free(x-1,x+4))continue;const g=flat(x,4);if(g<0||g>=SEA-1)continue;take(x-1,x+4);
    for(let i=0;i<4;i++)for(let j=1;j<=5;j++){const edge=i===0||i===3||j===1||j===5;if(edge){if(hs(x+i,g-j)<.8)set(x+i,g-j,38)}else set(x+i,g-j,0)}set(x+4,g-1,31)}
  return T}
function bbGenNether(seed,W,H){W=W||256;H=H||96;const T=new Uint8Array(W*H),hs=bbHash((seed|0)^0x5bd1e995);
  const n2=(x,y)=>{const i=Math.floor(x),j=Math.floor(y),fx=x-i,fy=y-j,ux=fx*fx*(3-2*fx),uy=fy*fy*(3-2*fy);return (hs(i,j)*(1-ux)+hs(i+1,j)*ux)*(1-uy)+(hs(i,j+1)*(1-ux)+hs(i+1,j+1)*ux)*uy};
  const set=(x,y,v)=>{if(x>=0&&y>=0&&x<W&&y<H)T[y*W+x]=v},get=(x,y)=>x>=0&&y>=0&&x<W&&y<H?T[y*W+x]:4,LAVA=Math.round(H*.8);
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){let v=32;const c=n2(x/22,y/11)*.7+n2(x/7+90,y/5)*.3;if(y>3&&y<H-4&&c>.47)v=y>=LAVA?33:0;
    if(v===32){const r=hs(x,y);if(r<.03)v=36;else if(r<.05&&n2(x/6,y/6)>.6)v=35}if(y<2||y>=H-2)v=4;set(x,y,v)}
  for(let x=0;x<W;x++)for(let y=3;y<H-4;y++){if(get(x,y)===0&&get(x,y-1)===32&&hs(x,y+500)<.05){for(let k=0;k<3;k++)if(get(x+k-1,y)===0)set(x+k-1,y,34);set(x,y+1,34)}
    if(get(x,y)===0&&get(x,y+1)===32&&hs(x,y+700)<.08&&y<LAVA)set(x,y+1,35)}
  /* nether fortresses: long brick bridges with rooms */
  const nf=Math.max(1,Math.round(2*W/256));for(let k=0;k<nf;k++){const x0=10+Math.floor(hs(k,801)*(W-70)),y0=Math.round(H*.45)+Math.floor(hs(k,802)*10),len=40+Math.floor(hs(k,803)*20);
    for(let i=0;i<len;i++){const x=x0+i;for(let j=-5;j<0;j++)set(x,y0+j,0);set(x,y0,37);set(x,y0+1,37);if(i%8===0)for(let j=y0+2;j<H-2&&get(x,j)!==37;j++){if(get(x,j)===33||get(x,j)===0||get(x,j)===32)set(x,j,37)}if(i%4===0)set(x,y0-1,37)}
    for(let r=0;r<2;r++){const rx=x0+8+r*(len>>1);for(let i=0;i<9;i++)for(let j=-6;j<=0;j++){const edge=i===0||i===8||j===-6;set(rx+i,y0+j,edge?37:0)}set(rx,y0-1,0);set(rx,y0-2,0);set(rx+8,y0-1,0);set(rx+8,y0-2,0);set(rx+4,y0-1,31);set(rx+4,y0-5,34)}}
  return T}
function bbSpawn(T,W,H){W=W||256;H=H||96;for(let dx=0;dx<40;dx++){const x=(W>>1)+(dx%2?-1:1)*(dx>>1);for(let y=0;y<H;y++){const v=T[y*W+x];if(!v||v===21||v===22)continue;if(v===5||v===6||v===8)break;return{x:x+.5,y:y-.6}}}return{x:(W>>1)+.5,y:10}}
/* what you find in a chest the first time it is opened */
function bbLootRoll(r,nether){const L=nether?[['gold',1,4,.6],['quartz',2,6,.6],['obsidian',1,3,.4],['gem',1,2,.35],['glowstone',1,4,.4],['cooked_meat',1,3,.4],['gem_sword',1,1,.08],['igniter',1,1,.2]]
  :[['iron',1,4,.7],['gold',1,3,.5],['coal',2,6,.7],['gem',1,2,.3],['apple',1,3,.5],['bread',1,2,.4],['torch',4,8,.6],['cooked_meat',1,3,.4],['iron_pick',1,1,.12],['iron_sword',1,1,.1],['gem_sword',1,1,.04],['obsidian',1,4,.2],['igniter',1,1,.15]];
  const s=new Array(27).fill(null);for(const [it,a,b,ch] of L)if(r()<ch){let k=Math.floor(r()*27),g=0;while(s[k]&&g++<30)k=(k+1)%27;s[k]={id:it,n:a+Math.floor(r()*(b-a+1))}}if(s.every(x=>!x))s[13]={id:'coal',n:3};return s}

const b64e = u8 => { let s = ""; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return btoa(s); };
const b64d = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
function smpClean(c) {
  c = c && typeof c === "object" ? c : {};
  const str = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, n);
  const num = (v, a, b) => Math.max(a, Math.min(b, Math.floor(+v || 0)));
  const cur = c.cur && typeof c.cur === "object" ? c.cur : {};
  const iid = v => { v = String(v == null ? "" : v).toLowerCase(); return BB_ITEMS.test(v) ? v : ""; };
  const items = (Array.isArray(c.items) ? c.items : []).slice(0, 24).map(x => {
    if (!x || typeof x !== "object") return null; const id = String(x.id || "").toLowerCase(); if (!/^c_[a-z0-9_]{1,14}$/.test(id)) return null;
    const r = x.r && typeof x.r === "object" ? x.r : {}, g = Array.isArray(r.g) ? r.g : [];
    return { id, n: str(x.n, 24) || id, k: ["item", "block", "food", "weapon", "tool"].includes(x.k) ? x.k : "item", col: /^#[0-9a-f]{6}$/i.test(x.col) ? x.col : "#e63946",
      ic: ["gem", "ingot", "orb", "dust", "stick", "apple", "plain", "ore", "bricks", "planks", "glow"].includes(x.ic) ? x.ic : "gem", v: num(x.v, 0, 20), lt: num(x.lt, 0, 15),
      r: { g: [0, 1, 2].map(i => [0, 1, 2].map(j => iid((g[i] || [])[j]))), n: num(r.n, 1, 64) }, sm: iid(x.sm) };
  }).filter(Boolean);
  const seen = new Set(), items2 = items.filter(x => !seen.has(x.id) && seen.add(x.id));
  return {
    name: str(c.name, 32) || "My SMP", desc: str(c.desc, 140), motd: str(c.motd, 140), rules: str(c.rules, 400), pub: c.pub ? 1 : 0,
    mode: c.mode === "creative" ? "creative" : "survival", prot: num(c.prot, 0, 40), time: ["day", "night"].includes(c.time) ? c.time : "cycle", nether: c.nether === 0 ? 0 : 1,
    cur: { n: str(cur.n, 16) || "Coins", s: str(cur.s, 3) || "¢", start: num(cur.start, 0, 1e6), mine: num(cur.mine, 0, 100) },
    shop: (Array.isArray(c.shop) ? c.shop : []).slice(0, 30).map(x => x && typeof x === "object" ? { it: iid(x.it), n: num(x.n, 1, 999), cur: x.cur === "bc" ? "bc" : "smp", p: num(x.p, 1, x.cur === "bc" ? 100000 : 1e9) } : null).filter(x => x && x.it),
    cmds: (Array.isArray(c.cmds) ? c.cmds : []).slice(0, 30).map(x => x && typeof x === "object" ? { n: str(x.n, 16).toLowerCase().replace(/[^a-z0-9_]/g, ""), a: String(x.a == null ? "" : x.a).replace(/[\u0000-\u0009\u000b-\u001f<>]/g, "").slice(0, 600), cd: num(x.cd, 0, 86400), own: x.own ? 1 : 0 } : null).filter(x => x && x.n && !["help", "bal", "pay", "shop", "spawn", "list", "cmds", "money", "setspawn", "kick", "mode", "time", "reset", "rules"].includes(x.n)),
    items: items2,
  };
}
/* the game engine of one Ball Blocks world (used by BFWorld for "bb-" names, and by the old BBWorld class) */
class BBEngine {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.w = [null, null]; this.cfg = null; this.cfgT = 0; this.cdm = new Map(); this.dirty = [0, 0]; }
  acc() { return this.env.ACC.get(this.env.ACC.idFromName("accounts")); }
  async getArr(d) {
    const S = this.ctx.storage, pre = d ? "n" : "w", nc = await S.get(pre + "#");
    if (nc) { const parts = await S.get(Array.from({ length: nc }, (_, i) => pre + i)); let s = ""; for (let i = 0; i < nc; i++) s += parts.get(pre + i) || ""; return b64d(s); }
    if (!d) { const old = await S.get("w"); if (old) return b64d(old); }
    return null;
  }
  async putArr(d) {
    const S = this.ctx.storage, pre = d ? "n" : "w", s = b64e(this.w[d]), CH = 100000, n = Math.ceil(s.length / CH), o = { [pre + "#"]: n };
    for (let i = 0; i < n; i++) o[pre + i] = s.slice(i * CH, (i + 1) * CH);
    await S.put(o);
  }
  async load() {
    if (this.w[0]) return;
    const S = this.ctx.storage; this.id = this.id || (await S.get("id")) || "";
    const st = await S.get(["seed", "spawn", "t0", "W", "H"]);
    let T = await this.getArr(0);
    if (!T) { this.W = BB_NW; this.H = BB_NH; this.seed = Math.floor(Math.random() * 1e9); T = bbGen(this.seed, this.W, this.H); this.w[0] = T; this.spawn = bbSpawn(T, this.W, this.H); this.t0 = Date.now(); await S.put({ seed: this.seed, spawn: this.spawn, t0: this.t0, W: this.W, H: this.H }); await this.putArr(0); }
    else { this.w[0] = T; this.W = st.get("W") || 256; this.H = st.get("H") || 96; this.seed = st.get("seed") || 1; this.spawn = st.get("spawn") || bbSpawn(T, this.W, this.H); this.t0 = st.get("t0") || Date.now(); }
  }
  async nether() { if (this.w[1]) return this.w[1]; let N = await this.getArr(1); if (!N) { N = bbGenNether(this.seed, this.W, this.H); this.w[1] = N; await this.putArr(1); } this.w[1] = N; return N; }
  async getCfg(force) {
    const id = this.id || "";
    if (id.startsWith("pub")) return (this.cfg = { id, name: "Public Server " + id.slice(3), official: 1, pub: 1, mode: "survival", prot: 10, time: "cycle", nether: 1, motd: "Welcome! Be nice and build something cool.", rules: "No griefing other players' builds.", cur: { n: "Coins", s: "¢", start: 0, mine: 0 }, shop: [], cmds: [], items: [], owner: "" });
    if (!force && this.cfg && Date.now() - this.cfgT < 60000) return this.cfg;
    try { const c = await this.acc().smpCfg(id); if (c) { this.cfg = c; this.cfgT = Date.now(); } else this.cfg = null; } catch (e) {}
    return this.cfg;
  }
  async reload() { await this.getCfg(true); if (this.cfg) this.bcast({ t: "cfg", cfg: this.pubCfg() }); }
  async wipe() { for (const o of this.ctx.getWebSockets()) { try { o.send(JSON.stringify({ t: "kick", m: "This SMP was deleted." })); o.close(1000, "bye"); } catch (e) {} } await this.ctx.storage.deleteAll(); this.w = [null, null]; }
  pubCfg() { const c = this.cfg || {}; return { name: c.name, motd: c.motd, rules: c.rules, mode: c.mode, prot: c.prot, time: c.time, nether: c.nether === 0 ? 0 : 1, cur: c.cur, shop: c.shop, items: c.items || [], cmds: (c.cmds || []).map(x => ({ n: x.n, own: x.own })), official: c.official ? 1 : 0 }; }
  socks() { return this.ctx.getWebSockets().filter(o => (o.deserializeAttachment() || {}).pid); }
  bcast(m, skip, d) { const raw = typeof m === "string" ? m : JSON.stringify(m); for (const o of this.ctx.getWebSockets()) if (o !== skip) { if (d != null && ((o.deserializeAttachment() || {}).d || 0) !== d) continue; try { o.send(raw); } catch (e) {} } }
  tell(ws, m) { try { ws.send(JSON.stringify(m)); } catch (e) {} }
  sys(ws, m) { this.tell(ws, { t: "c", sys: 1, m }); }
  async report() { try { if (this.id) await this.acc().smpCount(this.id, this.socks().length); } catch (e) {} }
  async fetch(req) {
    const id = String(new URL(req.url).searchParams.get("id") || "");
    if (!BB_ID.test(id)) return new Response("bad", { status: 400 });
    if (this.id !== id) { this.id = id; await this.ctx.storage.put("id", id); }
    const pair = new WebSocketPair(); this.ctx.acceptWebSocket(pair[1]);
    if (this.ctx.getWebSockets().length > BB_MAX) { this.tell(pair[1], { t: "kick", m: "This server is full." }); try { pair[1].close(1000, "full"); } catch (e) {} }
    else pair[1].serializeAttachment({ bb: 1, pid: "", ln: "", n: "", t: 0, k: 0, d: 0 });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async alarm() { for (const d of [0, 1]) if (this.w[d] && this.dirty[d]) { this.dirty[d] = 0; await this.putArr(d); } if (this.spawnDirty) { this.spawnDirty = 0; await this.ctx.storage.put("spawn", this.spawn); } }
  mark(d) { this.dirty[d] = 1; if (!this.alarmOn) { this.alarmOn = 1; this.ctx.storage.setAlarm(Date.now() + 8000).then(() => { this.alarmOn = 0; }, () => { this.alarmOn = 0; }); } }
  timeNow() { const c = this.cfg || {}; if (c.time === "day") return 0.25; if (c.time === "night") return 0.75; return ((Date.now() - (this.t0 || 0)) / 600000) % 1; }
  async bal(ln, d) {
    if (!ln) return 0; const k = "bal:" + ln; let v = await this.ctx.storage.get(k); const had = v != null;
    if (!had) v = (this.cfg && this.cfg.cur && this.cfg.cur.start) || 0;
    if (d) { v = Math.max(0, Math.min(1e12, v + d)); await this.ctx.storage.put(k, v); } else if (!had) await this.ctx.storage.put(k, v);
    return v;
  }
  find(name) { name = String(name || "").toLowerCase(); for (const o of this.socks()) { const a = o.deserializeAttachment(); if (a.n.toLowerCase() === name || a.ln === name) return [o, a]; } return [null, null]; }
  ckey(d, x, y) { return "c:" + (d ? 1 : 0) + ":" + (x | 0) + ":" + (y | 0); }
  cleanCont(c) {
    if (!c || typeof c !== "object" || !Array.isArray(c.s)) return null;
    const s = c.s.slice(0, 27).map(x => x && typeof x === "object" && BB_ITEMS.test(String(x.id)) ? { id: String(x.id), n: Math.max(1, Math.min(64, x.n | 0)) } : null);
    return { k: c.k === "f" ? "f" : "c", s, burn: Math.max(0, +c.burn || 0), bm: Math.max(0, +c.bm || 0), pr: Math.max(0, +c.pr || 0) };
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 8000) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; } if (!m || typeof m !== "object") return;
    const a = ws.deserializeAttachment() || {}, now = Date.now();
    if (now - a.t > 1000) { a.t = now; a.k = 0; } if (++a.k > 60) { ws.serializeAttachment(a); return; }
    await this.load(); const cfg = await this.getCfg();
    if (!cfg) { this.tell(ws, { t: "kick", m: "This SMP does not exist any more." }); try { ws.close(1000, "bye"); } catch (e) {} return; }
    const W = this.W, H = this.H;
    if (m.t === "hi") {
      if (a.pid) return;
      const pid = /^q[a-z0-9]{4,12}$/.test(m.pid) ? m.pid : "q" + Math.random().toString(36).slice(2, 10);
      let ln = ""; try { if (m.auth && typeof m.auth === "object") ln = await this.acc().who(m.auth); } catch (e) {}
      if (ln) for (const o of this.socks()) { const b = o.deserializeAttachment(); if (b.ln === ln) { this.tell(o, { t: "kick", m: "You joined from another place." }); try { o.close(1000, "dup"); } catch (e) {} } }
      a.pid = pid; a.ln = ln || ""; a.n = String(m.n || "Player").replace(/[\u0000-\u001f<>]/g, "").slice(0, 16) || "Player"; a.col = /^#[0-9a-f]{6}$/i.test(m.col) ? m.col : "#4cc9f0"; a.d = 0;
      a.own = !!(ln && cfg.owner && ln === cfg.owner); ws.serializeAttachment(a);
      const pl = this.socks().filter(o => o !== ws).map(o => { const b = o.deserializeAttachment(); return { pid: b.pid, n: b.n, col: b.col, x: b.x || 0, y: b.y || 0, d: b.d || 0 }; });
      this.tell(ws, { t: "w", W, H, tiles: b64e(this.w[0]), spawn: this.spawn, cfg: this.pubCfg(), you: { pid, own: a.own, ln: a.ln, bal: a.ln ? await this.bal(a.ln) : 0 }, pl, time: this.timeNow() });
      this.bcast({ t: "join", pid, n: a.n, col: a.col }, ws); this.bcast({ t: "c", sys: 1, m: a.n + " joined." }, ws);
      await this.report(); return;
    }
    if (!a.pid) return;
    const D = m.d ? 1 : 0;
    if (m.t === "dim") {
      if (D && cfg.nether === 0) return this.sys(ws, "The Nether is turned off on this server.");
      const T = D ? await this.nether() : this.w[0]; a.d = D; ws.serializeAttachment(a);
      this.tell(ws, { t: "wd", d: D, tiles: b64e(T) }); this.bcast({ t: "p", pid: a.pid, x: a.x || 0, y: a.y || 0, d: D }, ws); return;
    }
    if (m.t === "p") { a.x = +m.x || 0; a.y = +m.y || 0; a.d = D; ws.serializeAttachment(a); this.bcast(JSON.stringify({ t: "p", pid: a.pid, d: D, x: Math.round(a.x * 100) / 100, y: Math.round(a.y * 100) / 100, f: m.f ? 1 : 0, sw: m.sw ? 1 : 0, it: String(m.it || "").slice(0, 16) }), ws); return; }
    if (m.t === "b") {
      const x = m.x | 0, y = m.y | 0, v = m.v | 0; if (x < 0 || y < 0 || x >= W || y >= H || v < 0 || v > 127) return;
      const T = D ? await this.nether() : this.w[0], old = T[y * W + x]; if (old === 4) return;
      if (!D && cfg.prot && !a.own && Math.abs(x - this.spawn.x) < cfg.prot && Math.abs(y - this.spawn.y) < cfg.prot) { this.tell(ws, { t: "b", d: D, x, y, v: old }); return this.sys(ws, "The spawn area is protected."); }
      T[y * W + x] = v; this.mark(D); this.bcast({ t: "b", d: D, x, y, v }, ws);
      if ((old === 31 || old === 40) && v !== old) { const k = this.ckey(D, x, y), c = await this.ctx.storage.get(k); await this.ctx.storage.delete(k); if (c && c.s) this.tell(ws, { t: "spill", s: c.s.filter(Boolean) }); else if (old === 31 && !c) this.tell(ws, { t: "spill", s: bbLootRoll(Math.random, D).filter(Boolean) }); }
      if ((v === 31 || v === 40) && old !== v) await this.ctx.storage.put(this.ckey(D, x, y), { k: v === 40 ? "f" : "c", s: new Array(v === 40 ? 3 : 27).fill(null) });
      if (v === 0 && old && cfg.cur && cfg.cur.mine && a.ln) { const nb = await this.bal(a.ln, cfg.cur.mine); this.tell(ws, { t: "bal", v: nb }); }
      return;
    }
    if (m.t === "co") {
      const x = m.x | 0, y = m.y | 0, T = D ? await this.nether() : this.w[0], v = T[y * W + x] || 0; if (v !== 31 && v !== 40) return;
      const k = this.ckey(D, x, y); let c = await this.ctx.storage.get(k);
      if (!c) { c = v === 40 ? { k: "f", s: [null, null, null] } : { k: "c", s: bbLootRoll(Math.random, D) }; await this.ctx.storage.put(k, c); }
      this.tell(ws, { t: "ct", d: D, x, y, c }); return;
    }
    if (m.t === "cs") {
      const x = m.x | 0, y = m.y | 0, T = D ? await this.nether() : this.w[0], v = T[y * W + x] || 0; if (v !== 31 && v !== 40) return;
      const c = this.cleanCont(m.c); if (!c) return; await this.ctx.storage.put(this.ckey(D, x, y), c); this.bcast({ t: "ct", d: D, x, y, c }, ws, D); return;
    }
    if (m.t === "buy") {
      const it = (cfg.shop || [])[m.i | 0]; if (!it || it.cur !== "smp") return;
      if (!a.ln) return this.sys(ws, "Sign in to use the shop.");
      const b = await this.bal(a.ln); if (b < it.p) return this.sys(ws, "Not enough " + cfg.cur.n + ".");
      const nb = await this.bal(a.ln, -it.p); this.tell(ws, { t: "bal", v: nb }); this.tell(ws, { t: "do", a: [["give", it.it, it.n]] }); return this.sys(ws, "Bought " + it.n + " " + it.it.replace(/_/g, " ") + ".");
    }
    if (m.t === "c") { const txt = String(m.m || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 200); if (!txt) return; if (txt[0] === "/") return this.cmd(ws, a, cfg, txt); this.bcast({ t: "c", n: a.n, m: txt }); return; }
  }
  async cmd(ws, a, cfg, txt) {
    const p = txt.slice(1).split(/\s+/), c = (p[0] || "").toLowerCase(), own = a.own, cur = cfg.cur || { n: "Coins", s: "¢" };
    const need = () => { if (!own) { this.sys(ws, "Only the owner can do that."); return false; } return true; };
    if (c === "help") return this.sys(ws, "Commands: /bal /pay <player> <amount> /shop /spawn /list /rules /cmds" + (own ? " · Owner: /money <player> <amount> /setspawn /kick <player> /mode survival|creative /time day|night|cycle /reset" : ""));
    if (c === "bal") return this.sys(ws, a.ln ? "You have " + (await this.bal(a.ln)) + " " + cur.n + "." : "Sign in to have " + cur.n + ".");
    if (c === "rules") return this.sys(ws, cfg.rules || "No rules set.");
    if (c === "list") return this.sys(ws, "Online: " + this.socks().map(o => o.deserializeAttachment().n).join(", "));
    if (c === "spawn") return this.tell(ws, { t: "do", a: [["tp", this.spawn.x, this.spawn.y, 0]] });
    if (c === "shop") return this.tell(ws, { t: "do", a: [["shop"]] });
    if (c === "cmds") return this.sys(ws, (cfg.cmds || []).length ? "Server commands: " + cfg.cmds.filter(x => !x.own || own).map(x => "/" + x.n).join(" ") : "This server has no custom commands.");
    if (c === "pay") {
      const [o, b] = this.find(p[1]), n = Math.floor(+p[2] || 0);
      if (!a.ln) return this.sys(ws, "Sign in first."); if (!o || !b.ln) return this.sys(ws, "That player is not here (or not signed in)."); if (n < 1) return this.sys(ws, "Type an amount.");
      if ((await this.bal(a.ln)) < n) return this.sys(ws, "Not enough " + cur.n + ".");
      const mine = await this.bal(a.ln, -n), theirs = await this.bal(b.ln, n);
      this.tell(ws, { t: "bal", v: mine }); this.tell(o, { t: "bal", v: theirs }); this.sys(o, a.n + " paid you " + n + " " + cur.n + "."); return this.sys(ws, "Paid " + n + " " + cur.n + " to " + b.n + ".");
    }
    if (c === "money") { if (!need()) return; const [o, b] = this.find(p[1]), n = Math.floor(+p[2] || 0); if (!o || !b.ln) return this.sys(ws, "That player is not here (or not signed in)."); const v = await this.bal(b.ln, n); this.tell(o, { t: "bal", v }); return this.sys(ws, b.n + " now has " + v + " " + cur.n + "."); }
    if (c === "setspawn") { if (!need()) return; if (a.d) return this.sys(ws, "Set the spawn in the overworld."); this.spawn = { x: Math.round((a.x || 0) * 10) / 10, y: Math.round((a.y || 0) * 10) / 10 }; this.spawnDirty = 1; this.mark(0); this.bcast({ t: "spawn", spawn: this.spawn }); return this.sys(ws, "Spawn moved here."); }
    if (c === "kick") { if (!need()) return; const [o, b] = this.find(p[1]); if (!o || o === ws) return this.sys(ws, "That player is not here."); this.tell(o, { t: "kick", m: "You were kicked by the owner." }); try { o.close(1000, "kick"); } catch (e) {} return this.sys(ws, b.n + " was kicked."); }
    if (c === "mode" || c === "time") {
      if (!need()) return; if (cfg.official) return this.sys(ws, "Not on public servers.");
      const v = (p[1] || "").toLowerCase(), nc = Object.assign({}, cfg); delete nc.owner; delete nc.id;
      if (c === "mode") { if (!["survival", "creative"].includes(v)) return this.sys(ws, "/mode survival or /mode creative"); nc.mode = v; } else { if (!["day", "night", "cycle"].includes(v)) return this.sys(ws, "/time day, night or cycle"); nc.time = v; }
      try { await this.acc().smpSet(this.id, a.ln, nc); } catch (e) {}
      await this.getCfg(true); this.bcast({ t: "cfg", cfg: this.pubCfg(), time: this.timeNow() }); return this.sys(ws, "Done.");
    }
    if (c === "reset") {
      if (!need()) return; if (p[1] !== "confirm") return this.sys(ws, "This makes a brand new world. Type /reset confirm");
      const S = this.ctx.storage; this.seed = Math.floor(Math.random() * 1e9); this.W = BB_NW; this.H = BB_NH; this.w = [bbGen(this.seed, this.W, this.H), null]; this.spawn = bbSpawn(this.w[0], this.W, this.H);
      const L = await S.list({ prefix: "c:" }); for (const k of L.keys()) await S.delete(k); const NL = await S.list({ prefix: "n" }); for (const k of NL.keys()) await S.delete(k);
      await S.put({ seed: this.seed, spawn: this.spawn, W: this.W, H: this.H }); await this.putArr(0);
      for (const o of this.socks()) { const b = o.deserializeAttachment(); b.d = 0; o.serializeAttachment(b); }
      this.bcast({ t: "reset", W: this.W, H: this.H, tiles: b64e(this.w[0]), spawn: this.spawn }); return;
    }
    const cc = (cfg.cmds || []).find(x => x.n === c);
    if (!cc) return this.sys(ws, "Unknown command. Type /help");
    if (cc.own && !own) return this.sys(ws, "Only the owner can use /" + c + ".");
    const key = c + "|" + (a.ln || a.pid), last = this.cdm.get(key) || 0;
    if (cc.cd && Date.now() - last < cc.cd * 1000) return this.sys(ws, "Wait " + Math.ceil((cc.cd * 1000 - (Date.now() - last)) / 1000) + "s before using /" + c + " again.");
    this.cdm.set(key, Date.now());
    const acts = [], sub = s => s.replace(/\{player\}/g, a.n).replace(/\{arg\}/g, p.slice(1).join(" ").slice(0, 60));
    for (const line of cc.a.split("\n").slice(0, 12)) {
      const q = line.trim().split(/\s+/), k = (q[0] || "").toLowerCase(), rest = sub(line.trim().slice(q[0] ? q[0].length : 0).trim());
      if (k === "say") this.sys(ws, rest);
      else if (k === "broadcast") this.bcast({ t: "c", sys: 1, m: rest });
      else if (k === "money") { const n = Math.max(-1e6, Math.min(1e6, Math.floor(+q[1] || 0))); if (a.ln && n) this.tell(ws, { t: "bal", v: await this.bal(a.ln, n) }); }
      else if (k === "give" && BB_ITEMS.test(q[1] || "")) acts.push(["give", q[1], Math.max(1, Math.min(999, Math.floor(+q[2] || 1)))]);
      else if (k === "tp") acts.push(q[1] === "spawn" ? ["tp", this.spawn.x, this.spawn.y, 0] : ["tp", Math.max(1, Math.min(this.W - 2, +q[1] || 0)), Math.max(1, Math.min(this.H - 3, +q[2] || 0))]);
      else if (k === "heal") acts.push(["heal"]);
    }
    if (acts.length) this.tell(ws, { t: "do", a: acts });
  }
  async webSocketClose(ws, code) { this.bye(ws); try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch (e) {} }
  async webSocketError(ws) { this.bye(ws); }
  bye(ws) { const a = ws.deserializeAttachment() || {}; if (a.pid) { this.bcast({ t: "left", pid: a.pid }, ws); this.bcast({ t: "c", sys: 1, m: a.n + " left." }, ws); } this.ctx.waitUntil(this.report()); }
}
/* kept so old deployments with the BBW binding still work */
export class BBWorld extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); this.e = new BBEngine(ctx, env); }
  async fetch(req) { return this.e.fetch(req); }
  async reload() { return this.e.reload(); }
  async wipe() { return this.e.wipe(); }
  async alarm() { return this.e.alarm(); }
  async webSocketMessage(ws, raw) { return this.e.webSocketMessage(ws, raw); }
  async webSocketClose(ws, code) { return this.e.webSocketClose(ws, code); }
  async webSocketError(ws) { return this.e.webSocketError(ws); }
}
