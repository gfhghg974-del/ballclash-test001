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
 *   /fchat            a player's own live line for friend messages (no public chat on it)
 *   /api/pk/*         Parkour: publish, list, play and like levels made in the level editor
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
      if (p === "/ping") { const ok = await stub(env.LOBBY, "lobby").ping(); return json({ ok: "ballclash", v: 5, cf: 1, ann: 1, fr: 1, pk: 1, lobby: ok }); }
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
async function hashPw(pw, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: enc.encode(salt), iterations: 20000, hash: "SHA-256" }, k, 256));
}
const validName = u => typeof u === "string" && /^[A-Za-z0-9_]{3,16}$/.test(u);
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
  return { name: u.name, ig, t: TITLES.includes(pr.t) ? pr.t : "noob", d: String(pr.d || "").slice(0, 150), cfg };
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
      return R(200, { me, fr: await Promise.all(F.fr.map(card)), in: await Promise.all(F.in.map(card)), out: F.out.slice(), un: F.un });
    }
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
      return R(200, { list: ((await S.get(key)) || []).slice(-60) });
    }
    if (p === "/api/dm/send") {
      if (!F.fr.includes(other)) return R(403, { error: "You can only message friends." });
      const m = String(b.m || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 300);
      let inv = null;
      if (b.inv && typeof b.inv === "object" && /^(room|dc)$/.test(b.inv.k) && /^[A-Z]{5}$/.test(b.inv.code)) inv = { k: b.inv.k, code: b.inv.code };
      if (!m && !inv) return R(400, { error: "Type a message." });
      const pp = await S.get("p:" + me);
      const msg = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), f: me, fu: pp ? pp.name : me, fi: pp ? pp.ig : "", to: other, m, inv, ts: Date.now() };
      const list = ((await S.get(key)) || []).concat(msg).slice(-60);
      G.un[me] = Math.min(99, (G.un[me] || 0) + 1);
      await S.put({ [key]: list, ["f:" + other]: G });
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
      if (b.sort === "top") L = L.slice().sort((a, c) => (c.lk * 3 + c.cl) - (a.lk * 3 + a.cl));
      else if (b.sort === "plays") L = L.slice().sort((a, c) => c.pl - a.pl);
      else L = L.slice().sort((a, c) => c.ts - a.ts);
      return R(200, { list: L.slice(0, 60) });
    }
    if (p === "/api/pk/get") {
      if (this.limited("g" + ip, 60)) return R(429, { error: "Slow down a little." });
      const lv = await S.get("pk:" + String(b.id || "").slice(0, 20));
      if (!lv) return R(404, { error: "That level is gone." });
      const L = await idx(), e = L.find(x => x.id === lv.id); if (e) { e.pl++; await S.put("pki", L); }
      return R(200, { lv: { id: lv.id, n: lv.n, m: lv.m, by: lv.by } });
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
      if (m.length < 3 || m.some(r => !/^[.#=~J><^vLSCGMV]*$/.test(r))) return R(400, { error: "That level has something wrong in it." });
      const all = m.join(""); if ((all.match(/S/g) || []).length !== 1 || !all.includes("G")) return R(400, { error: "A level needs one start (S) and a goal (G)." });
      let L = await idx(); const mine = L.filter(x => x.byl === me);
      const pp = await S.get("p:" + me);
      const old = lv.id && mine.find(x => x.id === lv.id);
      if (!old && mine.length >= 30) return R(400, { error: "You can have 30 levels online. Delete one first." });
      const id = old ? old.id : "pk" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const by = pp ? (pp.ig || pp.name) : me;
      await S.put("pk:" + id, { id, n, m, by, byl: me, ts: Date.now() });
      if (old) Object.assign(old, { n, by, w: Math.max(...m.map(r => r.length)), h: m.length, ts: Date.now() });
      else L.push({ id, n, by, byl: me, w: Math.max(...m.map(r => r.length)), h: m.length, ts: Date.now(), pl: 0, cl: 0, lk: 0 });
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
  async api(p, b, auth, ip) {
    const S = this.ctx.storage, R = (status, body) => ({ status, body });
    if (p.startsWith("/api/fr/") || p.startsWith("/api/dm/")) return this.friends(p, b, auth, ip);
    if (p.startsWith("/api/pk/")) return this.parkour(p, b, auth, ip);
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
      const u = { name: b.u, save: { prof: { t: b.t, d: typeof b.d === "string" ? b.d : "" } }, cfg: Object.assign({}, b.cfg && typeof b.cfg === "object" ? b.cfg : {}, { name: typeof b.ig === "string" ? b.ig : "" }) };
      const prev = await S.get("p:" + ln), pp = pubProf(u);
      if (prev && prev.ig && prev.ig.toLowerCase() !== pp.ig.toLowerCase()) await S.delete("n:" + prev.ig.toLowerCase() + ":" + ln);
      await S.put({ ...profKeys(ln, u), ["k:" + ln]: kh });
      return R(200, { ok: true });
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
      return R(200, { players: [...out.values()].slice(0, 15) });
    }
    if (p === "/api/signup" || p === "/api/login") {
      if (this.limited(ip)) return R(429, { error: "Too many tries. Wait a minute." });
      if (!validName(b.u)) return R(400, { error: "Username: 3 to 16 letters, numbers or _" });
      if (!validPw(b.p)) return R(400, { error: "Password needs at least 4 characters" });
      const ln = b.u.toLowerCase();
      let u = await S.get("u:" + ln);
      if (p === "/api/signup") {
        if (u) return R(409, { error: "That username is taken" });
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
