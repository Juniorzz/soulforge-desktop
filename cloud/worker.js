// SoulForge Desktop cloud: each account's optimizer settings (so they follow it to every PC) and, for the app's
// creator only, the list of accounts using the app. Cloudflare Worker + one KV namespace bound as SF.
//
// Storage: one KV key per account, "a:<id>", where id = SHA-256(lower(playerName) + "|" + createdAt) computed in the
// game page. createdAt never leaves the player's PC, so nobody can read or overwrite another account's settings from
// the name alone. The listing shown to the creator comes from each key's small metadata (one KV list call).
//
// Variables (Settings → Variables and Secrets): CREATOR_HASH = SHA-256 hex of the creator key (only the hash is here).
//
// Network code: accounts playing from the same internet connection get the same code, so the creator can see them
// together. It is a salted one-way hash of the connection's IP address (IPv6: its /64 network), cut to 12 characters:
// the IP itself is never stored and can't be recovered from the code.

const ORIGINS = ['https://jogar.soulforgeidle.com', 'https://play.soulforgeidle.com', 'https://soulforgeidle.com'];
const MAX_BODY = 16384;

const cors = (req) => {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Creator-Key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
};
const json = (req, body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) } });
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const short = (v, n) => String(v == null ? '' : v).slice(0, n);
const netCode = async (req, env) => {
  let ip = req.headers.get('CF-Connecting-IP') || '';
  if (ip.includes(':')) ip = ip.split(':').slice(0, 4).join(':'); // IPv6: a home's devices share the first 64 bits
  return ip ? (await hex('sf-net|' + (env.CREATOR_HASH || '') + '|' + ip)).slice(0, 12) : '';
};
const SEEN_EVERY = 3 * 3600e3; // a read refreshes "last seen" at most this often (KV writes are limited per day)

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url), p = url.pathname;

    // the creator's list of accounts using the app
    if (p === '/users' && req.method === 'GET') {
      const key = req.headers.get('X-Creator-Key') || '';
      if (!env.CREATOR_HASH || !key || (await hex(key)) !== env.CREATOR_HASH) return json(req, { error: 'forbidden' }, 403);
      const users = [];
      let cursor;
      do {
        const r = await env.SF.list({ prefix: 'a:', cursor });
        for (const k of r.keys) if (k.metadata) users.push(k.metadata);
        cursor = r.list_complete ? null : r.cursor;
      } while (cursor);
      users.sort((a, b) => (b.s || 0) - (a.s || 0));
      return json(req, { users, at: Date.now() });
    }

    // one account's settings
    const m = p.match(/^\/a\/([0-9a-f]{64})$/);
    if (!m) return json(req, { error: 'not found' }, 404);
    const k = 'a:' + m[1];
    if (req.method === 'GET') {
      const { value, metadata } = await env.SF.getWithMetadata(k, 'text');
      const v = value ? JSON.parse(value) : null;
      // the hourly read keeps the network code and "last seen" current without a write every hour
      if (v && metadata) {
        const net = await netCode(req, env), now = Date.now();
        if (metadata.i !== net || now - (metadata.s || 0) > SEEN_EVERY) await env.SF.put(k, value, { metadata: { ...metadata, i: net, s: now } });
      }
      return json(req, v ? { cfg: v.cfg || null, at: v.at || 0 } : { cfg: null, at: 0 });
    }
    if (req.method === 'PUT') {
      const raw = await req.text();
      if (raw.length > MAX_BODY) return json(req, { error: 'too large' }, 413);
      let b; try { b = JSON.parse(raw); } catch (_) { return json(req, { error: 'bad json' }, 400); }
      if (!b || typeof b !== 'object' || (b.cfg != null && typeof b.cfg !== 'object')) return json(req, { error: 'bad body' }, 400);
      const old = (await env.SF.get(k, 'json')) || {};
      const now = Date.now();
      // settings: the newer copy wins (a PC that was offline doesn't overwrite a later change from another PC)
      const newer = b.cfg && (+b.at || 0) >= (old.at || 0);
      const pcs = Array.isArray(old.pcs) ? old.pcs : [];
      const pc = short(b.pc, 16);
      if (pc && !pcs.includes(pc)) pcs.push(pc);
      const v = {
        cfg: newer ? b.cfg : old.cfg || null,
        at: newer ? +b.at || now : old.at || 0,
        first: old.first || now,
        pcs: pcs.slice(-20),
        mc: /^[0-9a-f]{24}$/.test(b.mc || '') ? b.mc : old.mc || '', // the app's per-PC id (all accounts on that PC share it)
      };
      const meta = { n: short(b.name, 32), o: short(b.opt, 16), a: short(b.app, 16), s: now, f: v.first, p: v.pcs.length, i: await netCode(req, env), m: /^[0-9a-f]{24}$/.test(b.mc || '') ? b.mc : old.mc || '' };
      await env.SF.put(k, JSON.stringify(v), { metadata: meta });
      return json(req, { ok: true, cfg: v.cfg, at: v.at });
    }
    return json(req, { error: 'method' }, 405);
  },
};
