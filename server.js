'use strict';
/*
  Born Roadmap Boards — server
  Node 18+, one dependency (pg). Needs DATABASE_URL (Railway Postgres).
  Env:
    DATABASE_URL     Postgres connection string (required)
    ALLOWED_DOMAIN   e.g. borntheagency.com — only these emails can sign up (recommended)
    PGSSL            set to "require" if your Postgres needs SSL (Railway internal URL does not)
    FRAME_ANCESTORS  who may embed this site in an iframe (default 'self'), e.g. https://your-borndesk.up.railway.app
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const ALLOWED_DOMAIN = (process.env.ALLOWED_DOMAIN || '').toLowerCase().replace(/^@/, '').trim();
const FRAME_ANCESTORS = process.env.FRAME_ANCESTORS || "'self'";
const SESSION_DAYS = 30;
const SNAPSHOT_EVERY_MS = 15 * 60 * 1000;
const SNAPSHOT_KEEP_DAYS = 60;
const MAX_CARDS = 3000, MAX_LINKS = 6000, MAX_LANES = 10;
const VIS = ['private', 'team', 'public'];
const TEMPLATES = {
  roadmap: [
    { name: 'Internal · In use', sub: 'Live tools the studio runs on' },
    { name: 'Internal · Next up', sub: 'Green-lit, being scoped or built' },
    { name: 'Productise', sub: 'Hardening internal tools for client use' },
    { name: 'Client solutions', sub: 'Tools and services clients use or buy' }],
  nnl: [
    { name: 'Now', sub: 'In progress' },
    { name: 'Next', sub: 'Up after current work' },
    { name: 'Later', sub: 'Worth doing, not yet scheduled' }],
  blank: []
};

/* ---------------- database ---------------- */
function makePool() {
  if (process.env.PG_MEM === '1') { // local testing only
    const { newDb } = require('pg-mem');
    const { Pool } = newDb().adapters.createPg();
    return new Pool();
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Add a Postgres database in Railway and link it to this service.');
    process.exit(1);
  }
  const { Pool } = require('pg');
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === 'require' ? { rejectUnauthorized: false } : false,
    max: 10
  });
}
const pool = makePool();
const q = (sql, params) => pool.query(sql, params);

async function migrate() {
  const stmts = [
    `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pass TEXT NOT NULL, is_admin BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', share_token TEXT UNIQUE NOT NULL, data JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ)`,
    `CREATE TABLE IF NOT EXISTS board_snapshots (id SERIAL PRIMARY KEY, board_id TEXT NOT NULL, data JSONB NOT NULL, reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    `CREATE INDEX IF NOT EXISTS board_snapshots_board ON board_snapshots (board_id, created_at)`
  ];
  for (const s of stmts) await q(s);
}

/* ---------------- helpers ---------------- */
const newId = (n = 12) => crypto.randomBytes(n).toString('base64url');
const str = (v, max) => String(v ?? '').slice(0, max);
const num = (v, d = 0) => (Number.isFinite(+v) ? Math.max(-1e6, Math.min(1e6, Math.round(+v))) : d);
const pick = (v, list, d) => (list.includes(v) ? v : d);
const ID_RE = /^[\w-]{1,40}$/;
const isoDate = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00Z')) ? v : '');

function cleanCard(d) {
  d = d && typeof d === 'object' ? d : {};
  return {
    title: str(d.title, 140), notes: str(d.notes, 4000), x: num(d.x), y: num(d.y),
    status: pick(d.status, ['idea', 'scoping', 'building', 'live', 'paused'], 'idea'),
    kind: pick(d.kind, ['internal', 'client', 'platform', 'idea'], 'idea'),
    effort: pick(d.effort, ['s', 'm', 'l', 'xl'], 'm'),
    pri: pick(d.pri, ['high', 'med', 'low'], 'med'),
    owner: str(d.owner, 60), quarter: str(d.quarter, 20), stage: str(d.stage, 60),
    start: isoDate(d.start), due: isoDate(d.due)
  };
}
const cleanLink = d => ({ from: str(d && d.from, 40), to: str(d && d.to, 40), label: str(d && d.label, 60) });
const cleanLanes = a => (Array.isArray(a) ? a : []).slice(0, MAX_LANES).map(l => ({ name: str(l && l.name, 60) || 'Lane', sub: str(l && l.sub, 120) }));
function normData(d) {
  d = d && typeof d === 'object' ? d : {};
  return {
    cards: d.cards && typeof d.cards === 'object' ? d.cards : {},
    links: d.links && typeof d.links === 'object' ? d.links : {},
    lanes: Array.isArray(d.lanes) ? d.lanes : []
  };
}

async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return `s1$${salt.toString('base64')}$${h.toString('base64')}`;
}
async function checkPw(pw, stored) {
  try {
    const [, s, h] = stored.split('$');
    const hb = Buffer.from(h, 'base64');
    const c = await scrypt(pw, Buffer.from(s, 'base64'), hb.length);
    return crypto.timingSafeEqual(c, hb);
  } catch { return false; }
}

function send(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 2e6) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
    req.on('error', reject);
  });
}
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const isHttps = req => (req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https';
function sessionCookie(req, token, maxAge) {
  return `rb_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}
async function currentUser(req) {
  const t = cookies(req).rb_session;
  if (!t || !ID_RE.test(t.slice(0, 40)) || t.length > 64) return null;
  const r = await q(`SELECT u.id, u.email, u.name, u.is_admin, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1`, [t]);
  const u = r.rows[0];
  if (!u || new Date(u.expires_at) < new Date()) return null;
  return { id: u.id, email: u.email, name: u.name, isAdmin: !!u.is_admin };
}
const publicUser = u => u && { id: u.id, name: u.name, email: u.email, isAdmin: u.isAdmin };

// login throttle
const attempts = new Map();
function throttled(ip) {
  const a = attempts.get(ip), t = Date.now();
  if (!a || t - a.t > 15 * 60e3) { attempts.set(ip, { n: 1, t }); return false; }
  a.n++; return a.n > 12;
}
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

/* ---------------- boards ---------------- */
async function getBoard(id) {
  const r = await q(`SELECT b.*, u.name AS owner_name FROM boards b JOIN users u ON u.id = b.owner_id WHERE b.id = $1 AND b.deleted_at IS NULL`, [id]);
  return r.rows[0] || null;
}
const canView = (b, u) => !!u && (b.owner_id === u.id || b.visibility !== 'private');
const canEdit = (b, u) => !!u && (b.owner_id === u.id || b.visibility !== 'private');
const canManage = (b, u) => !!u && (b.owner_id === u.id || u.isAdmin);
function boardOut(b, u, pub) {
  const mng = !pub && canManage(b, u);
  return {
    id: pub ? undefined : b.id, name: b.name, visibility: b.visibility,
    owner: { id: pub ? undefined : b.owner_id, name: b.owner_name },
    canEdit: !pub && canEdit(b, u), canManage: mng, isOwner: !pub && !!u && b.owner_id === u.id,
    shareToken: !pub && (mng || b.visibility === 'public') ? b.share_token : undefined,
    data: normData(b.data), version: b.version, updatedAt: b.updated_at
  };
}
async function snapshot(client, boardId, data, reason) {
  await client.query(`INSERT INTO board_snapshots (board_id, data, reason) VALUES ($1, $2, $3)`, [boardId, JSON.stringify(data), reason]);
}
async function withBoardLock(boardId, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query(`SELECT data, version FROM boards WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [boardId]);
    if (!r.rows[0]) { await c.query('ROLLBACK'); return null; }
    const out = await fn(c, normData(r.rows[0].data), r.rows[0].version);
    await c.query('COMMIT');
    return out;
  } catch (e) { try { await c.query('ROLLBACK'); } catch {} throw e; } finally { c.release(); }
}
async function maybeAutoSnapshot(c, boardId, before) {
  const s = await c.query(`SELECT created_at FROM board_snapshots WHERE board_id = $1 ORDER BY created_at DESC LIMIT 1`, [boardId]);
  if (!s.rows[0] || Date.now() - new Date(s.rows[0].created_at).getTime() > SNAPSHOT_EVERY_MS) await snapshot(c, boardId, before, 'auto');
}

/* ---------------- live updates (SSE) ---------------- */
const subs = new Map(); // boardId -> Set<res>
function subscribe(req, res, boardId, isPublic) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  res.isPublic = isPublic;
  let set = subs.get(boardId); if (!set) subs.set(boardId, set = new Set());
  set.add(res);
  req.on('close', () => { set.delete(res); if (!set.size) subs.delete(boardId); });
}
function broadcast(boardId, msg, filter) {
  const set = subs.get(boardId); if (!set) return;
  const s = `data: ${JSON.stringify(msg)}\n\n`;
  for (const r of set) if (!filter || filter(r)) r.write(s);
}
function dropPublic(boardId) {
  const set = subs.get(boardId); if (!set) return;
  for (const r of [...set]) if (r.isPublic) { r.write(`data: ${JSON.stringify({ type: 'gone' })}\n\n`); r.end(); set.delete(r); }
}
setInterval(() => { for (const set of subs.values()) for (const r of set) r.write(': ping\n\n'); }, 25000);
setInterval(() => {
  q(`DELETE FROM board_snapshots WHERE created_at < now() - interval '${SNAPSHOT_KEEP_DAYS} days'`).catch(() => {});
  q(`DELETE FROM sessions WHERE expires_at < now()`).catch(() => {});
}, 6 * 3600e3);

/* ---------------- routes ---------------- */
async function api(req, res, p, m) {
  if (m !== 'GET' && req.headers['x-requested-with'] !== 'roadmap') return send(res, 403, { error: 'Bad request' });
  let mt;

  if (p === '/api/health') return send(res, 200, { ok: true });

  // public, read-only
  if ((mt = p.match(/^\/api\/public\/([\w-]{8,40})(\/events)?$/)) && m === 'GET') {
    const r = await q(`SELECT b.*, u.name AS owner_name FROM boards b JOIN users u ON u.id = b.owner_id WHERE b.share_token = $1 AND b.deleted_at IS NULL AND b.visibility = 'public'`, [mt[1]]);
    const b = r.rows[0]; if (!b) return send(res, 404, { error: 'This board is not public' });
    if (mt[2]) return subscribe(req, res, b.id, true);
    return send(res, 200, { board: boardOut(b, null, true) });
  }

  // auth
  if (p === '/api/auth/signup' && m === 'POST') {
    const b = await readBody(req);
    const email = str(b.email, 200).trim().toLowerCase(), name = str(b.name, 80).trim(), pw = String(b.password || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { error: 'Enter a valid email' });
    if (!name) return send(res, 400, { error: 'Enter your name' });
    if (pw.length < 8) return send(res, 400, { error: 'Password needs at least 8 characters' });
    if (ALLOWED_DOMAIN && !email.endsWith('@' + ALLOWED_DOMAIN)) return send(res, 403, { error: `Use your @${ALLOWED_DOMAIN} email` });
    if ((await q(`SELECT 1 FROM users WHERE email = $1`, [email])).rows[0]) return send(res, 409, { error: 'That email already has an account' });
    const count = +(await q(`SELECT count(*) AS n FROM users`)).rows[0].n;
    const id = newId(9);
    await q(`INSERT INTO users (id, email, name, pass, is_admin) VALUES ($1, $2, $3, $4, $5)`, [id, email, name, await hashPw(pw), count === 0]);
    const token = newId(24);
    await q(`INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)`, [token, id, new Date(Date.now() + SESSION_DAYS * 864e5)]);
    return send(res, 200, { user: { id, email, name, isAdmin: count === 0 } }, { 'Set-Cookie': sessionCookie(req, token, SESSION_DAYS * 86400) });
  }
  if (p === '/api/auth/login' && m === 'POST') {
    if (throttled(clientIp(req))) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const b = await readBody(req);
    const r = await q(`SELECT * FROM users WHERE email = $1`, [str(b.email, 200).trim().toLowerCase()]);
    const u = r.rows[0];
    if (!u || !(await checkPw(String(b.password || ''), u.pass))) return send(res, 401, { error: 'Email or password is wrong' });
    const token = newId(24);
    await q(`INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)`, [token, u.id, new Date(Date.now() + SESSION_DAYS * 864e5)]);
    return send(res, 200, { user: { id: u.id, email: u.email, name: u.name, isAdmin: !!u.is_admin } }, { 'Set-Cookie': sessionCookie(req, token, SESSION_DAYS * 86400) });
  }
  if (p === '/api/auth/logout' && m === 'POST') {
    const t = cookies(req).rb_session; if (t) await q(`DELETE FROM sessions WHERE token = $1`, [t]);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  const user = await currentUser(req);
  if (p === '/api/me') return send(res, 200, { user: publicUser(user), allowedDomain: ALLOWED_DOMAIN || null });
  if (!user) return send(res, 401, { error: 'Sign in first' });

  if (p === '/api/boards' && m === 'GET') {
    const r = await q(`SELECT b.id, b.name, b.visibility, b.owner_id, b.data, b.updated_at, u.name AS owner_name FROM boards b JOIN users u ON u.id = b.owner_id WHERE b.deleted_at IS NULL AND (b.owner_id = $1 OR b.visibility <> 'private') ORDER BY b.updated_at DESC`, [user.id]);
    return send(res, 200, {
      boards: r.rows.map(b => {
        const d = normData(b.data), cs = Object.values(d.cards);
        return { id: b.id, name: b.name, visibility: b.visibility, owner: { id: b.owner_id, name: b.owner_name }, isOwner: b.owner_id === user.id, updatedAt: b.updated_at, cardCount: cs.length, lanes: d.lanes.length, preview: cs.slice(0, 300).map(c => [num(c.x), num(c.y), str(c.status, 10)]) };
      })
    });
  }
  if (p === '/api/boards' && m === 'POST') {
    const b = await readBody(req);
    const id = newId(9), name = str(b.name, 100).trim() || 'Untitled board';
    const data = { cards: {}, links: {}, lanes: cleanLanes(TEMPLATES[b.template] || TEMPLATES.roadmap) };
    await q(`INSERT INTO boards (id, owner_id, name, visibility, share_token, data) VALUES ($1, $2, $3, $4, $5, $6)`, [id, user.id, name, pick(b.visibility, VIS, 'private'), newId(18), JSON.stringify(data)]);
    return send(res, 200, { id });
  }

  if (!(mt = p.match(/^\/api\/boards\/([\w-]{1,40})(?:\/([\w-]+))?$/))) return send(res, 404, { error: 'Not found' });
  const [, bid, sub] = mt;
  const board = await getBoard(bid);
  if (!board || !canView(board, user)) return send(res, 404, { error: 'Board not found or you don’t have access' });

  if (!sub && m === 'GET') return send(res, 200, { board: boardOut(board, user) });
  if (sub === 'events' && m === 'GET') return subscribe(req, res, bid, false);

  if (sub === 'ops' && m === 'POST') {
    if (!canEdit(board, user)) return send(res, 403, { error: 'View only' });
    const body = await readBody(req);
    const ops = (Array.isArray(body.ops) ? body.ops : []).slice(0, 500).filter(o => o && (o.t === 'cards' || o.t === 'links') && ID_RE.test(String(o.id)));
    const clean = ops.map(o => ({ t: o.t, id: String(o.id), v: o.v == null ? null : (o.t === 'cards' ? cleanCard(o.v) : cleanLink(o.v)) }));
    const result = await withBoardLock(bid, async (c, data, version) => {
      const before = JSON.parse(JSON.stringify(data));
      for (const o of clean) {
        const map = data[o.t];
        if (o.v === null) delete map[o.id];
        else {
          if (!map[o.id] && Object.keys(map).length >= (o.t === 'cards' ? MAX_CARDS : MAX_LINKS)) continue;
          map[o.id] = o.v;
        }
      }
      await maybeAutoSnapshot(c, bid, before);
      const v = version + 1;
      await c.query(`UPDATE boards SET data = $2, version = $3, updated_at = now() WHERE id = $1`, [bid, JSON.stringify(data), v]);
      return v;
    });
    if (result == null) return send(res, 404, { error: 'Board not found' });
    broadcast(bid, { type: 'ops', ops: clean, version: result, client: str(body.client, 40) });
    return send(res, 200, { version: result });
  }

  if (!sub && m === 'PATCH') {
    const b = await readBody(req);
    if (!canEdit(board, user)) return send(res, 403, { error: 'View only' });
    if (b.visibility !== undefined && !canManage(board, user)) return send(res, 403, { error: 'Only the owner can change who sees this board' });
    const name = b.name !== undefined ? (str(b.name, 100).trim() || board.name) : board.name;
    const vis = b.visibility !== undefined ? pick(b.visibility, VIS, board.visibility) : board.visibility;
    if (b.lanes !== undefined) {
      await withBoardLock(bid, async (c, data, version) => {
        await snapshot(c, bid, data, 'before lane change');
        data.lanes = cleanLanes(b.lanes);
        await c.query(`UPDATE boards SET data = $2, version = $3 WHERE id = $1`, [bid, JSON.stringify(data), version + 1]);
      });
    }
    await q(`UPDATE boards SET name = $2, visibility = $3, updated_at = now() WHERE id = $1`, [bid, name, vis]);
    if (vis !== 'public') dropPublic(bid);
    broadcast(bid, { type: 'meta' });
    return send(res, 200, { board: boardOut(await getBoard(bid), user) });
  }

  if (sub === 'share-token' && m === 'POST') {
    if (!canManage(board, user)) return send(res, 403, { error: 'Only the owner can do that' });
    await q(`UPDATE boards SET share_token = $2 WHERE id = $1`, [bid, newId(18)]);
    dropPublic(bid); broadcast(bid, { type: 'meta' });
    return send(res, 200, { board: boardOut(await getBoard(bid), user) });
  }

  if (sub === 'duplicate' && m === 'POST') {
    const id = newId(9);
    await q(`INSERT INTO boards (id, owner_id, name, visibility, share_token, data) VALUES ($1, $2, $3, 'private', $4, $5)`, [id, user.id, str(board.name + ' (copy)', 100), newId(18), JSON.stringify(normData(board.data))]);
    return send(res, 200, { id });
  }

  if (sub === 'history' && m === 'GET') {
    if (!canManage(board, user)) return send(res, 403, { error: 'Only the owner can see history' });
    const r = await q(`SELECT id, reason, created_at, data FROM board_snapshots WHERE board_id = $1 ORDER BY created_at DESC LIMIT 100`, [bid]);
    return send(res, 200, { snapshots: r.rows.map(s => ({ id: s.id, reason: s.reason, at: s.created_at, cards: Object.keys(normData(s.data).cards).length })) });
  }

  if (sub === 'restore' && m === 'POST') {
    if (!canManage(board, user)) return send(res, 403, { error: 'Only the owner can restore' });
    const b = await readBody(req);
    const s = (await q(`SELECT data FROM board_snapshots WHERE id = $1 AND board_id = $2`, [num(b.snapshotId, -1), bid])).rows[0];
    if (!s) return send(res, 404, { error: 'Snapshot not found' });
    await withBoardLock(bid, async (c, data, version) => {
      await snapshot(c, bid, data, 'before restore');
      await c.query(`UPDATE boards SET data = $2, version = $3, updated_at = now() WHERE id = $1`, [bid, JSON.stringify(normData(s.data)), version + 1]);
    });
    broadcast(bid, { type: 'reload' });
    return send(res, 200, { ok: true });
  }

  if (!sub && m === 'DELETE') {
    if (!canManage(board, user)) return send(res, 403, { error: 'Only the owner can delete this board' });
    await q(`UPDATE boards SET deleted_at = now() WHERE id = $1`, [bid]); // soft delete: data is kept in the database
    broadcast(bid, { type: 'gone' });
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Not found' });
}

let indexHtml = null;
function serveIndex(res) {
  if (!indexHtml || process.env.NODE_ENV !== 'production') indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'));
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(indexHtml);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`);
  const p = new URL(req.url, 'http://x').pathname, m = req.method;
  try {
    if (p.startsWith('/api/')) return await api(req, res, p, m);
    if (m === 'GET' || m === 'HEAD') return serveIndex(res);
    send(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    if (!e.status) console.error(e);
  }
});

migrate().then(() => server.listen(PORT, () => console.log(`Roadmap boards on :${PORT}${ALLOWED_DOMAIN ? ` (sign-ups limited to @${ALLOWED_DOMAIN})` : ' (WARNING: ALLOWED_DOMAIN not set, anyone can sign up)'}`)))
  .catch(e => { console.error('Database setup failed:', e); process.exit(1); });
