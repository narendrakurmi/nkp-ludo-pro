/* NKP LUDO — पूरा सर्वर (2D + 3D एक साथ), बिना किसी बाहरी package के (Node 16+).
 *
 *   node server.js            → PORT env (डिफ़ॉल्ट 10000)
 *
 *   2D गेम:  WebSocket  /ws      + REST /api/*  (register, login, profile, leaderboard, recover ...)
 *   3D गेम:  WebSocket  /ws3d    (server3d.js — इसी फ़ोल्डर में रखें)
 *
 *   डेटा (खाते/दोस्त) DATA_DIR/nkp2d.json में सेव होता है (DATA_DIR env, डिफ़ॉल्ट ./data).
 *   ध्यान: Render की मुफ़्त सेवा की डिस्क हर री-डिप्लॉय/री-स्टार्ट पर मिट जाती है → खाते भी मिट जाएँगे।
 *   खाते स्थायी रखने के लिए Render Disk (paid) लगाकर DATA_DIR उसी पर रखें। रूम/खेल (2D/3D) डिस्क के बिना भी चलते हैं।
 */
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const VERSION_CODE = parseInt(process.env.VERSION_CODE || '0', 10);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const COLORS = ['RED', 'GREEN', 'YELLOW', 'BLUE'];
const TURN_AWAY = 5000;        // बारी वाले का नेट कटे तो इतने ms बाद बारी आगे बढ़ जाती है (सीट फिर भी GRACE_GAME तक रुकी रहती है)
const GRACE_GAME = 15000;       // खेल के बीच नेट कटने पर सीट इतने ms रुकी रहती है
const GRACE_LOBBY = 20000;

/* ================= डेटा (JSON फ़ाइल) ================= */
let DB = { users: {}, sessions: {}, friends: {} };
const DB_FILE = path.join(DATA_DIR, 'nkp2d.json');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); DB = Object.assign(DB, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
/* मुफ़्त स्थायी डेटाबेस (वैकल्पिक): Firebase Realtime Database REST।
 *   FIREBASE_URL    = https://<प्रोजेक्ट>-default-rtdb.firebaseio.com
 *   FIREBASE_SECRET = (वैकल्पिक) Database secret / auth token
 * सेट हों तो खाते वहाँ सेव होते हैं और Render री-स्टार्ट पर नहीं मिटते। */
const FB = (process.env.FIREBASE_URL || '').replace(/\/+$/, ''), FBS = process.env.FIREBASE_SECRET || '';
const fbUrl = () => FB + '/nkp_ludo_db.json' + (FBS ? '?auth=' + encodeURIComponent(FBS) : '');
async function loadRemote() {
  if (!FB) return;
  try { const r = await fetch(fbUrl()); if (r.ok) { const j = await r.json(); if (j && typeof j === 'object') DB = Object.assign({ users: {}, sessions: {}, friends: {} }, j); console.log('Firebase से खाते लोड:', Object.keys(DB.users || {}).length); } else console.error('Firebase load', r.status); }
  catch (e) { console.error('Firebase load fail', e.message); }
}
let saveT = null;
function saveDB() {
  if (saveT) return;
  saveT = setTimeout(async () => {
    saveT = null;
    try { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(DB)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); } catch (e) { console.error('save fail', e.message); }
    if (FB) { try { const r = await fetch(fbUrl(), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DB) }); if (!r.ok) console.error('Firebase save', r.status); } catch (e) { console.error('Firebase save fail', e.message); } }
  }, FB ? 4000 : 1500);
}
const key = (s) => String(s || '').trim().toLowerCase();
const hash = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const rnd = (n) => crypto.randomBytes(n).toString('hex');
function newRecovery() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ', D = '23456789'; let a = '', d = ''; for (let i = 0; i < 5; i++) { a += A[crypto.randomInt(A.length)]; d += D[crypto.randomInt(D.length)]; } return a + '-' + d; }
function mkSession(u) { const t = rnd(24); DB.sessions[t] = { u, at: Date.now() }; return t; }
function authUser(req) {
  const h = String(req.headers['authorization'] || ''); const t = h.replace(/^Bearer\s+/i, '');
  const s = DB.sessions[t]; if (!s) return null; const u = DB.users[s.u]; return u || null;
}

/* ================= REST ================= */
function json(res, code, o) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,authorization', 'access-control-allow-methods': 'GET,POST,PUT,OPTIONS' });
  res.end(JSON.stringify(o));
}
function body(req, cb) {
  let n = 0; const a = [];
  req.on('data', (d) => { n += d.length; if (n > 1.5e6) { req.destroy(); return; } a.push(d); });
  req.on('end', () => { let o = {}; try { o = JSON.parse(Buffer.concat(a).toString('utf8') || '{}'); } catch (e) {} cb(o); });
}
const NUM = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
const authHits = new Map();   // ip -> [समय...]
function tooMany(req, kind, max, windowMs) {   // पासवर्ड-अंदाज़े / फ़र्ज़ी खाते रोकने के लिए (scrypt भारी है)
  const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
  const k = kind + '|' + ip, n = Date.now(), a = (authHits.get(k) || []).filter((x) => n - x < windowMs);
  a.push(n); authHits.set(k, a); return a.length > max;
}
setInterval(() => { const n = Date.now(); authHits.forEach((a, k) => { if (!a.length || n - a[a.length - 1] > 3600e3) authHits.delete(k); }); }, 600e3).unref();
function handleHttp(req, res) {
  const url = (req.url || '/').split('?'); const p = url[0].replace(/\/+$/, '') || '/';
  if (req.method === 'POST' && (p === '/api/login' || p === '/api/recover' || p === '/api/password') && tooMany(req, 'auth', 120, 300000)) return json(res, 429, { ok: false, error: 'बहुत ज़्यादा कोशिशें — 5 मिनट बाद फिर करें' });
  if (req.method === 'POST' && p === '/api/register' && tooMany(req, 'reg', 20, 3600000)) return json(res, 429, { ok: false, error: 'बहुत ज़्यादा नए खाते — कुछ देर बाद फिर करें' });
  if (req.method === 'OPTIONS') return json(res, 204, {});
  if (p === '/' || p === '/api/wake') return json(res, 200, { ok: true, status: 'awake', server: 'NKP Ludo', rooms2d: rooms.size, online: conns.size });
  if (p === '/api/stats' || p === '/health') {
    let started = 0, pl = 0; rooms.forEach((r) => { if (r.started) started++; pl += live(r).length; });
    return json(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()), connections: conns.size, rooms: rooms.size, gamesRunning: started, playersInRooms: pl, queue: queue.length, accounts: Object.keys(DB.users).length, persistent: !!FB, memMB: Math.round(process.memoryUsage().rss / 1048576) });
  }
  if (p === '/api/version') return json(res, 200, { ok: true, versionCode: VERSION_CODE });
  if (p === '/api/leaderboard') {
    const q = new URLSearchParams(url[1] || ''); const lim = Math.max(1, Math.min(100, parseInt(q.get('limit') || '20', 10) || 20));
    const list = Object.values(DB.users).map((u) => ({ username: u.username, totalEarned: NUM(u.profile && u.profile.totalEarned), gamesWon: NUM(u.profile && u.profile.gamesWon) }))
      .sort((a, b) => b.totalEarned - a.totalEarned).slice(0, lim);
    return json(res, 200, { ok: true, leaderboard: list });
  }
  if (p === '/api/register' && req.method === 'POST') return body(req, (b) => {
    const un = String(b.username || '').trim().slice(0, 40), pw = String(b.password || '');
    if (un.length < 3) return json(res, 200, { ok: false, error: 'Username कम से कम 3 अक्षर' });
    if (pw.length < 6) return json(res, 200, { ok: false, error: 'Password कम से कम 6 अक्षर' });
    if (DB.users[key(un)]) return json(res, 200, { ok: false, error: 'यह username पहले से है' });
    const salt = rnd(8), rc = newRecovery(), rsalt = rnd(8);
    DB.users[key(un)] = { username: un, salt, pw: hash(pw, salt), rsalt, rc: hash(rc, rsalt), created: Date.now(), profile: {} };
    saveDB(); json(res, 200, { ok: true, token: mkSession(key(un)), recoveryCode: rc });
  });
  if (p === '/api/login' && req.method === 'POST') return body(req, (b) => {
    const u = DB.users[key(b.username)];
    const fk = 'fail|' + key(b.username) + '|' + String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    const fa = (authHits.get(fk) || []).filter((x) => Date.now() - x < 600000);
    if (fa.length >= 8) return json(res, 429, { ok: false, error: 'इस खाते पर बहुत गलत कोशिशें — 10 मिनट बाद फिर करें' });
    if (!u || hash(b.password || '', u.salt) !== u.pw) { fa.push(Date.now()); authHits.set(fk, fa); return json(res, 200, { ok: false, error: 'Username या password गलत' }); }
    json(res, 200, { ok: true, token: mkSession(key(u.username)) });
  });
  if (p === '/api/profile') {
    const u = authUser(req); if (!u) return json(res, 401, { ok: false, error: 'login चाहिए' });
    if (req.method === 'GET') return json(res, 200, { ok: true, profile: u.profile || {} });
    if (req.method === 'PUT') return body(req, (b) => {
      const o = u.profile || {};
      ['coins', 'gems', 'totalEarned', 'gamesWon', 'gamesLost', 'gamesPlayed', 'playerLevel', 'playerXP'].forEach((k) => { if (typeof b[k] === 'number' && isFinite(b[k])) o[k] = b[k]; });
      ['name', 'phone', 'email', 'avatar'].forEach((k) => { if (typeof b[k] === 'string') o[k] = b[k].slice(0, k === 'avatar' ? (FB ? 40000 : 400000) : 80); });
      if (b.backup && typeof b.backup === 'object') o.backup = b.backup;
      u.profile = o; saveDB(); json(res, 200, { ok: true });
    });
  }
  if (p === '/api/recovery-code' && req.method === 'POST') {
    const u = authUser(req); if (!u) return json(res, 401, { ok: false, error: 'login चाहिए' });
    const rc = newRecovery(); u.rc = hash(rc, u.rsalt || (u.rsalt = rnd(8))); saveDB(); return json(res, 200, { ok: true, recoveryCode: rc });
  }
  if (p === '/api/recover' && req.method === 'POST') return body(req, (b) => {
    const u = DB.users[key(b.username)];
    if (!u || !u.rc || hash(String(b.recoveryCode || '').trim().toUpperCase(), u.rsalt) !== u.rc) return json(res, 200, { ok: false, error: 'Username या recovery code गलत' });
    if (String(b.newPassword || '').length < 6) return json(res, 200, { ok: false, error: 'Password कम से कम 6 अक्षर' });
    u.salt = rnd(8); u.pw = hash(b.newPassword, u.salt); saveDB(); json(res, 200, { ok: true });
  });
  if (p === '/api/password' && req.method === 'POST') return body(req, (b) => {
    const u = authUser(req); if (!u) return json(res, 401, { ok: false, error: 'login चाहिए' });
    if (hash(b.oldPassword || '', u.salt) !== u.pw) return json(res, 200, { ok: false, error: 'पुराना password गलत' });
    if (String(b.newPassword || '').length < 6) return json(res, 200, { ok: false, error: 'Password कम से कम 6 अक्षर' });
    u.salt = rnd(8); u.pw = hash(b.newPassword, u.salt); saveDB(); json(res, 200, { ok: true });
  });
  json(res, 404, { ok: false, error: 'not found' });
}

/* ================= WebSocket (हाथ से) ================= */
function frame(str) {
  const p = Buffer.from(str, 'utf8'), n = p.length; let h;
  if (n < 126) h = Buffer.from([0x81, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, p]);
}
function send(c, o) { try { if (c && c.sock && !c.sock.destroyed) c.sock.write(frame(JSON.stringify(o))); } catch (e) {} }

/* ================= 2D गेम सर्वर ================= */
const conns = new Set();          // सभी 2D कनेक्शन
const rooms = new Map();          // code -> room
let queue = [];                   // quickMatch इंतज़ार
let cid = 0;

function code6() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (;;) { let s = ''; for (let i = 0; i < 5; i++) s += A[crypto.randomInt(A.length)]; if (!rooms.has(s)) return s; } }
const clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'`]/g, '').trim().slice(0, n || 14);
const live = (r) => r.players.filter((p) => !p.gone);
/* बारी-क्रम: घड़ी की दिशा RED→GREEN→YELLOW→BLUE (बोर्ड के हिसाब से). खेल शुरू होते ही क्रम जम जाता है (ord);
   बीच में जुड़ने वाले अंत में जुड़ते हैं, ताकि चल रहे खेल में कुछ न बदले. */
const RANK = { RED: 0, GREEN: 1, YELLOW: 2, BLUE: 3 };
const sorted = (r) => r.players.slice().sort(r.started ? ((a, b) => (a.ord - b.ord) || (a.seat - b.seat)) : ((a, b) => (RANK[a.color] - RANK[b.color]) || (a.seat - b.seat)));
function freezeOrder(r) { r.players.slice().sort((a, b) => (RANK[a.color] - RANK[b.color]) || (a.seat - b.seat)).forEach((p, i) => { p.ord = i; }); }
// खेल शुरू होने के बाद छोड़ चुके खिलाड़ी भी सूची में रहते हैं (उनकी गोटियाँ बोर्ड पर हैं, बारी-क्रम वही रहे)
const pubPlayers = (r) => sorted(r).filter((p) => r.started || !p.gone).map((p) => ({ playerNumber: p.seat, name: p.name, color: p.color, gone: !!p.gone }));
function toRoomFrom(r, o, me) {   // चैट/इमोजी/आवाज़: म्यूट किए या ब्लॉक किए भेजने वाले का संदेश नहीं जाता
  if (muted(me.name)) return;
  const k = key(me.name); r.players.forEach((p) => { if (p.conn && p !== me && !(p.conn.blocked && p.conn.blocked.has(k))) send(p.conn, o); });
}
function toRoom(r, o, except) { r.players.forEach((p) => { if (p.conn && p !== except) send(p.conn, o); }); }
function pushPlayers(r) { toRoom(r, { type: 'roomPlayers', players: pubPlayers(r) }); }
function freeColor(r, pref) { const used = new Set(r.players.filter((p) => r.started || !p.gone).map((p) => p.color)); const DEF = ['RED', 'YELLOW', 'GREEN', 'BLUE'];   // 2 खिलाड़ी = आमने-सामने
  const order = pref ? [pref].concat(DEF) : DEF; return order.find((c) => !used.has(c)) || 'RED'; }
function playerOf(c) { const r = c.room && rooms.get(c.room); if (!r) return []; return [r, r.players.find((p) => p.conn === c)]; }
function openRoomsList() {
  const a = [];
  rooms.forEach((r) => {
    if (r.winner) return;
    const n = live(r).length, tot = r.started ? r.players.length : n; if (n < 1 || tot >= 4) return;
    const host = r.players.find((p) => p.seat === r.host && !p.gone) || live(r)[0]; if (!host) return;
    if (r.started && !r.players.every((p) => p.gone || (p.conn && p.conn.cap >= 126))) return;   // पुराने ऐप वाले खेल में नया जुड़ नहीं सकता
    a.push({ roomId: r.code, host: host.name, players: n, max: 4, locked: !!r.pw, started: !!r.started });
  });
  return a.sort((x, y) => (x.started - y.started) || (y.players - x.players)).slice(0, 30);
}
function pushLobby() {
  const orl = openRoomsList(); conns.forEach((c) => { if (!c.room) send(c, { type: 'openRooms', rooms: orl, online: conns.size }); });
  const list = []; conns.forEach((c) => { if (c.name && !c.room) list.push({ id: c.id, name: c.name }); });
  conns.forEach((c) => { if (!c.room) send(c, { type: 'onlinePlayers', players: list, me: c.id }); });
}
let lobbyT = null; const lobbyDirty = () => { if (!lobbyT) lobbyT = setTimeout(() => { lobbyT = null; pushLobby(); }, 700); };
function friendsList(c) {
  if (!c.name) return;
  const f = (DB.friends[key(c.name)] || []).map((n) => ({ name: n, online: [...conns].some((x) => key(x.name) === key(n)) }));
  send(c, { type: 'friendsList', friends: f });
}

function newRoom(pw) { const r = { code: code6(), pw: String(pw || ''), players: [], started: false, turn: 0, state: null, created: Date.now(), winner: null }; rooms.set(r.code, r); return r; }
function addPlayer(r, c, name, color) {
  const used = new Set(r.players.map((p) => p.seat)); let seat = 1; while (used.has(seat)) seat++;
  const p = { seat, name: clean(name, 12) || ('खिलाड़ी ' + seat), color: color || freeColor(r), chosen: !!color, conn: c, gone: false, timer: null };
  if (r.started) p.ord = Math.max.apply(null, r.players.map((x) => x.ord || 0).concat(0)) + 1;
  r.players.push(p); c.room = r.code; return p;
}
function startRoom(r) {
  r.lastAct = Date.now(); lobbyDirty();
  freezeOrder(r); r.started = true; r.turn = 0; r.winner = null; r.tok = {}; r.lastDice = 0; r.state = null;
  toRoom(r, { type: 'startGame', players: pubPlayers(r) });
}
function dropRoomIfEmpty(r) { if (!r.players.some((p) => !p.gone)) rooms.delete(r.code); }
function removePlayer(r, p, why) {
  clearTimeout(p.timer); p.gone = true; if (p.conn) { p.conn.room = null; } p.conn = null;
  if (!r.started) {
    r.players = r.players.filter((x) => x !== p);
    if (!r.players.length) { rooms.delete(r.code); return; }
    if (why === 'host') { toRoom(r, { type: 'roomGone' }); r.players.forEach((x) => { if (x.conn) x.conn.room = null; }); rooms.delete(r.code); lobbyDirty(); return; }
    if (p.seat === r.host) r.host = Math.min.apply(null, r.players.map((x) => x.seat));
    pushPlayers(r); return;
  }
  if (why !== 'host') toRoom(r, { type: 'playerLeft', name: p.name });
  const left = live(r);
  if (left.length < 2) { toRoom(r, { type: 'opponentLeft' }); r.players.forEach((x) => { if (x.conn) x.conn.room = null; }); rooms.delete(r.code); lobbyDirty(); return; }
  pushPlayers(r);
  const order = sorted(r);
  if (order[r.turn] === p) advance(r, true);
}
/* अगला जीवित खिलाड़ी (सीट-क्रम के index पर) */
const isOut = (p) => p.gone || !p.conn;   // गया हुआ या अभी नेट-कटा: इसकी बारी छोड़कर आगे बढ़ो
function advance(r, stalled, want) {
  const order = sorted(r); let i = typeof want === 'number' ? want : r.turn + 1; i = ((i % order.length) + order.length) % order.length;
  for (let k = 0; k < order.length && isOut(order[i]); k++) i = (i + 1) % order.length;
  r.turn = i; toRoom(r, { type: 'turnChange', nextPlayer: i + 1, stalled: !!stalled });
}
function matchPair(a, b) {
  const r = newRoom('');
  const pa = addPlayer(r, a, a.name, 'RED'), pb = addPlayer(r, b, b.name, 'YELLOW'); pa.chosen = pb.chosen = true;
  freezeOrder(r); r.started = true; r.lastAct = Date.now();
  pushPlayers(r);
  send(a, { type: 'matched', roomId: r.code, playerNumber: pa.seat });
  send(b, { type: 'matched', roomId: r.code, playerNumber: pb.seat });
  lobbyDirty();
}

const BAD = /(madarchod|behenchod|bhenchod|chutiya|gandu|bhosd|randi|harami|mc\b|bc\b|fuck|bitch|asshole|\bgaand|मादरचोद|बहनचोद|भोसड|चूतिया|गांडू|रंडी|हरामी)/gi;
const mask = (s) => String(s).replace(BAD, '***');
const LIM = { chat: 400, quickmsg: 400, reaction: 400, voice: 0, createRoom: 2500, joinRoom: 600, friendAdd: 1500, quickMatch: 1500 };
const REP = new Map();      // नाम -> {by:Set(ip), until}
const muted = (name) => { const e = REP.get(key(name)); return !!e && e.until > Date.now(); };
const ipHits = new Map();   // ip -> [समय...]  (createRoom की सीमा)
function onMsg(c, m) {
  const t = m && m.type; if (!t) return;
  if (m.cap) c.cap = parseInt(m.cap, 10) || c.cap;      // नया ऐप हर संदेश में अपना संस्करण भेजता है; पुराना नहीं भेजता
  const nowT = Date.now();
  c.cnt = (c.cnt || 0) + 1; if (nowT - (c.cw || 0) > 1000) { c.cw = nowT; c.cnt = 1; }
  if (c.cnt > 60) return;                                   // 1 सेकंड में 60 से ज़्यादा संदेश = स्पैम
  const gap = LIM[t]; if (gap) { c.lt = c.lt || {}; if (nowT - (c.lt[t] || 0) < gap) return; c.lt[t] = nowT; }
  if (t === 'createRoom') { const a = ipHits.get(c.ip) || []; const rec = a.filter((x) => nowT - x < 600000); if (rec.length >= 12) return send(c, { type: 'error', message: 'बहुत ज़्यादा रूम — कुछ देर बाद कोशिश करें' }); rec.push(nowT); ipHits.set(c.ip, rec); }
  if (t === 'listRooms') return send(c, { type: 'openRooms', rooms: openRoomsList(), online: conns.size });
  if (t === 'block') { const n = key(clean(m.name, 20)); if (n) { (c.blocked = c.blocked || new Set()).add(n); send(c, { type: 'blocked', name: clean(m.name, 20) }); } return; }
  if (t === 'identify') { c.name = clean(m.name, 20) || 'Player'; friendsList(c); lobbyDirty(); return; }
  if (t === 'createRoom') {
    leave(c, false); if (!c.name) c.name = clean(m.name, 20);
    const r = newRoom(m.password); const p = addPlayer(r, c, m.name || c.name); r.host = p.seat;
    send(c, { type: 'roomCreated', roomId: r.code }); pushPlayers(r); lobbyDirty(); return;
  }
  if (t === 'joinRoom') {
    const r = rooms.get(String(m.roomId || '').trim().toUpperCase());
    if (!r) { send(c, { type: 'roomGone' }); send(c, { type: 'error', message: 'रूम नहीं मिला' }); return; }
    if (r.pw && r.pw !== String(m.password || '')) { send(c, { type: 'error', message: 'पासवर्ड गलत है' }); send(c, { type: 'wrongPassword' }); return; }
    if (r.started && !r.players.every((p) => p.gone || (p.conn && p.conn.cap >= 126)) ) { send(c, { type: 'error', message: 'खेल शुरू हो चुका (पुराने ऐप वाले खिलाड़ी बीच में जुड़ने को नहीं समझते)' }); send(c, { type: 'roomGone' }); return; }
    if (r.started && r.winner) { send(c, { type: 'error', message: 'यह खेल ख़त्म हो चुका' }); send(c, { type: 'roomGone' }); return; }
    if ((r.started ? r.players.length : live(r).length) >= 4) { send(c, { type: 'error', message: 'रूम भरा है' }); send(c, { type: 'roomFull' }); return; }
    leave(c, false); if (!c.name) c.name = clean(m.name, 20);
    const p = addPlayer(r, c, m.name || c.name);
    send(c, { type: 'roomJoined', roomId: r.code, playerNumber: p.seat });
    if (r.started) {   // खेल के बीच जुड़ना: चल रहे खिलाड़ियों का खेल जस का तस, नया खिलाड़ी बारी-क्रम के अंत में जुड़ता है
      pushPlayers(r);
      toRoom(r, { type: 'playerJoined', player: { playerNumber: p.seat, name: p.name, color: p.color } }, p);
      send(c, { type: 'startGame', players: pubPlayers(r) });
      if (r.state) send(c, { type: 'gameState', state: r.state });
      send(c, { type: 'turnChange', nextPlayer: r.turn + 1 });
      lobbyDirty(); return;
    }
    pushPlayers(r); lobbyDirty(); return;
  }
  if (t === 'quickMatch') {
    leave(c, false); c.name = clean(m.name, 20) || c.name || 'Player';
    queue = queue.filter((x) => x !== c && conns.has(x));
    const other = queue.shift();
    if (other) matchPair(other, c); else queue.push(c);
    return;
  }
  if (t === 'rejoin') {
    const r = rooms.get(String(m.roomId || '').toUpperCase()); const seat = parseInt(m.seat, 10);
    const p = r && r.players.find((x) => x.seat === seat);
    if (!r || !p || p.gone && !r.started) { send(c, { type: 'roomGone' }); return; }
    if (p.conn && p.conn !== c && !p.conn.dead) { send(c, { type: 'roomGone' }); return; }   // सीट पर कोई और ज़िंदा बैठा है
    clearTimeout(p.timer); clearTimeout(p.skipT); p.conn = c; p.gone = false; c.room = r.code; r.lastAct = Date.now(); if (r.started) toRoom(r, { type: 'playerBack', name: p.name }, p); if (m.name && !c.name) c.name = clean(m.name, 20);
    send(c, { type: 'rejoined', roomId: r.code, playerNumber: p.seat });
    pushPlayers(r);
    if (r.started) { if (r.state) send(c, { type: 'gameState', state: r.state }); send(c, { type: 'turnChange', nextPlayer: r.turn + 1 }); }
    return;
  }
  if (t === 'leaveRoom') { leave(c, true); return; }
  if (t === 'nkpInvite') {
    const to = [...conns].find((x) => x.id === m.to);
    if (!to || to.room) return send(c, { type: 'nkpInviteFailed', error: 'खिलाड़ी अब उपलब्ध नहीं' });
    send(to, { type: 'nkpInviteReceived', from: c.name || 'Player', fromId: c.id }); return;
  }
  if (t === 'nkpInviteAccept' || t === 'nkpInviteReject') {
    const from = [...conns].find((x) => x.id === m.to); if (!from) return;
    if (t === 'nkpInviteReject') return send(from, { type: 'nkpInviteRejected', by: c.name || 'Player' });
    if (from.room || c.room) return send(c, { type: 'nkpInviteFailed', error: 'खिलाड़ी अब उपलब्ध नहीं' });
    queue = queue.filter((x) => x !== c && x !== from); matchPair(from, c); return;
  }
  if (t === 'friendAdd') {
    const n = clean(m.name, 20); if (!n || !c.name) return send(c, { type: 'friendNotFound' });
    const known = [...conns].some((x) => key(x.name) === key(n)) || !!DB.users[key(n)];
    if (!known || key(n) === key(c.name)) return send(c, { type: 'friendNotFound' });
    const k = key(c.name); const f = DB.friends[k] || (DB.friends[k] = []);
    if (!f.some((x) => key(x) === key(n))) { f.push(n); saveDB(); }
    send(c, { type: 'friendAdded', name: n }); friendsList(c); return;
  }
  if (t === 'friendInvite') {
    const to = [...conns].find((x) => key(x.name) === key(m.name)); if (!to) return send(c, { type: 'friendNotFound' });
    send(to, { type: 'friendInvite', from: c.name || 'Player', roomId: String(m.roomId || '') }); return;
  }
  if (t === 'report') {
    console.log('REPORT', c.name, JSON.stringify(m).slice(0, 200));
    const n = key(clean(m.name, 20));
    if (n) {
      const e = REP.get(n) || { by: new Set(), until: 0 }; e.by.add(c.ip || c.id); REP.set(n, e);
      if (e.by.size >= 3) { e.until = Date.now() + 30 * 60000; e.by.clear(); console.log('AUTO-MUTE', n); }   // 3 अलग लोगों की रिपोर्ट → 30 मिनट चैट बंद
    }
    return send(c, { type: 'reportOk' });
  }

  /* ---- नीचे के संदेश रूम में ही चलते हैं ---- */
  const pr = playerOf(c); const r = pr[0], me = pr[1]; if (!r || !me) return;
  if (t === 'setName') { me.name = clean(m.name, 12) || me.name; pushPlayers(r); return; }
  if (t === 'setColor') {
    if (r.started) return;
    const col = String(m.color || '').toUpperCase(); if (COLORS.indexOf(col) < 0) return;
    if (r.players.some((p) => p !== me && !p.gone && p.color === col)) return send(c, { type: 'colorTaken' });
    me.color = col; me.chosen = true; pushPlayers(r); return;
  }
  if (t === 'startGame') {
    if (r.started) return;
    if (me.seat !== r.host && r.players.find((p) => p.seat === r.host && !p.gone)) return;   // सिर्फ़ host
    if (live(r).length < 2) return send(c, { type: 'error', message: 'कम से कम 2 खिलाड़ी चाहिए' });
    startRoom(r); return;
  }
  if (t === 'chat') { toRoomFrom(r, { type: 'chat', msg: mask(clean(m.msg, 200)), name: me.name }, me); return; }
  if (t === 'reaction') { toRoomFrom(r, { type: 'reaction', emoji: String(m.emoji || '').slice(0, 8), name: me.name }, me); return; }
  if (t === 'quickmsg') { toRoomFrom(r, { type: 'quickmsg', text: mask(clean(m.text, 40)), name: me.name }, me); return; }
  if (t === 'voice') { toRoomFrom(r, { type: 'voice', data: String(m.data || '').slice(0, 60000), seq: m.seq, name: me.name }, me); return; }
  if (!r.started) return;
  r.lastAct = Date.now();
  if (t === 'diceRoll') {
    const order = sorted(r);
    if (order[r.turn] !== me) return send(c, { type: 'notYourTurn', currentTurn: r.turn + 1 });
    const v = Math.max(1, Math.min(6, parseInt(m.value, 10) || 1));
    r.lastDice = v; toRoom(r, { type: 'diceRoll', player: m.player, value: v }, me); return;
  }
  if (t === 'tokenMove') {   /* चाल की जाँच (नरम): सिर्फ़ बारी वाले की, अपने रंग की, नियम के भीतर. असली खिलाड़ी की चाल कभी नहीं रुकती */
    const order = sorted(r), step = m.step, id = m.tokenId, col = String(m.player || '').toUpperCase();
    const bad = (why) => { if (process.env.DBGMOVE) console.log('REJ', why, col, id, step, 'old', (r.tok&&r.tok[col]||[])[id], 'dice', r.lastDice); send(c, { type: 'moveRejected', why, currentTurn: r.turn + 1 }); };
    if (order[r.turn] !== me) return bad('turn');
    if (col !== me.color || !(id >= 0 && id <= 3) || !Number.isInteger(step) || step < 0 || step > 56) return bad('range');
    const T = r.tok || (r.tok = {}), A = T[col] || (T[col] = [-1, -1, -1, -1]), old = A[id];
    if (old != null && old !== -2 && step !== old) {   /* वही स्थिति दोबारा आना (डुप्लिकेट संदेश) हानिरहित है */
      if (old === -1) { if (step !== 0 || (r.lastDice && r.lastDice !== 6)) return bad('leave'); }
      else if (step - old < 1 || step - old > 6 || (r.lastDice && step - old !== r.lastDice)) return bad('delta');
    }
    A[id] = step; toRoom(r, { type: 'tokenMove', player: m.player, tokenId: id, step }, me); return;
  }
  if (t === 'captured') { try { const V = r.tok && r.tok[String(m.victimColor || '').toUpperCase()]; if (V && m.victimTokenId >= 0 && m.victimTokenId <= 3) V[m.victimTokenId] = -1; } catch (e) {} toRoom(r, { type: 'captured', victimColor: m.victimColor, victimTokenId: m.victimTokenId }, me); return; }
  if (t === 'gameState') { if (m.state && typeof m.state === 'object') { r.state = m.state; if (m.state[me.color] && m.state[me.color].length === 4) { (r.tok || (r.tok = {}))[me.color] = m.state[me.color].map((x) => (Number.isInteger(x) ? x : -2)); } } toRoom(r, { type: 'gameState', state: m.state }, me); return; }
  if (t === 'turnChange') {
    if (r.started && sorted(r)[r.turn] !== me && !isOut(sorted(r)[r.turn])) return send(c, { type: 'turnChange', nextPlayer: r.turn + 1 }); /* पुराना/बासी turnChange – अनदेखा, सही टर्न वापस भेजो */
    const want = (parseInt(m.nextPlayer, 10) || 1) - 1; const order = sorted(r);
    let i = ((want % order.length) + order.length) % order.length;
    for (let k = 0; k < order.length && isOut(order[i]); k++) i = (i + 1) % order.length;
    r.turn = i;
    toRoom(r, { type: 'turnChange', nextPlayer: i + 1, stalled: i !== want }, i !== want ? null : me); return;
  }
  if (t === 'gameOver') { r.winner = m.winner; toRoom(r, { type: 'gameOver', winner: m.winner }, me); return; }
}

function leave(c, explicit) {
  queue = queue.filter((x) => x !== c);
  const pr = playerOf(c); const r = pr[0], p = pr[1]; c.room = null;
  if (!r || !p) return;
  removePlayer(r, p, !r.started && p.seat === r.host && explicit ? 'host' : 'left'); lobbyDirty();
}
function onClose(c) {
  c.dead = true; conns.delete(c); queue = queue.filter((x) => x !== c);
  const pr = playerOf(c); const r = pr[0], p = pr[1];
  if (r && p) {   // नेट कटा: सीट कुछ देर रोक कर रखो, फिर हटाओ
    p.conn = null; c.room = null;
    if (r.started) toRoom(r, { type: 'playerAway', name: p.name, seconds: Math.round(GRACE_GAME / 1000) });
    p.timer = setTimeout(() => { if (!p.conn && rooms.get(r.code) === r) removePlayer(r, p, 'left'); }, r.started ? GRACE_GAME : GRACE_LOBBY);
    if (r.started) { const order = sorted(r); if (order[r.turn] === p) {   /* बारी इसी की थी: थोड़ी देर बाद आगे बढ़ाओ, खेल न रुके */
      clearTimeout(p.skipT); p.skipT = setTimeout(() => { if (!p.conn && rooms.get(r.code) === r && sorted(r)[r.turn] === p && live(r).length >= 2) advance(r, true); }, TURN_AWAY); } }
  }
  lobbyDirty();
}

function attach2d(server) {
  server.on('upgrade', (req, sock) => {
    if (!req.url || req.url.split('?')[0] !== '/ws') return;     // /ws3d आदि दूसरे handler के लिए
    const k = req.headers['sec-websocket-key']; if (!k) return sock.destroy();
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(k + GUID).digest('base64') + '\r\n\r\n');
    sock.setNoDelay(true);
    const c = { id: 'c' + (++cid) + rnd(2), sock, name: '', room: null, last: Date.now(), dead: false, ip: String(req.headers['x-forwarded-for'] || sock.remoteAddress || '').split(',')[0].trim() }; conns.add(c);
    let buf = Buffer.alloc(0), frag = [];
    sock.on('data', (d) => {
      c.last = Date.now(); buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 15, fin = buf[0] & 128, masked = buf[1] & 128; let len = buf[1] & 127, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (len > 262144) return sock.destroy();
        if (buf.length < off + (masked ? 4 : 0) + len) return;
        let pl = buf.slice(off + (masked ? 4 : 0), off + (masked ? 4 : 0) + len);
        if (masked) { const mk = buf.slice(off, off + 4); pl = Buffer.from(pl.map((b, i) => b ^ mk[i % 4])); }
        buf = buf.slice(off + (masked ? 4 : 0) + len);
        if (op === 8) { sock.end(); return; }
        if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8A, pl.length]), pl])); continue; }
        if (op === 10) continue;
        if (op === 1 || op === 0) {
          frag.push(pl); if (!fin) continue;
          const txt = Buffer.concat(frag).toString('utf8'); frag = [];
          let o; try { o = JSON.parse(txt); } catch (e) { continue; }
          try { onMsg(c, o); } catch (e) { console.error('msg err', e); }
        }
      }
    });
    const gone = () => { if (!c.dead) onClose(c); }; sock.on('close', gone); sock.on('error', gone);
  });
}
// ping हर 25 s; 80 s तक कुछ न आए तो कनेक्शन मृत
setInterval(() => {
  const n = Date.now();
  conns.forEach((c) => { if (n - c.last > 80000) { try { c.sock.destroy(); } catch (e) {} } else { try { c.sock.write(Buffer.from([0x89, 0])); } catch (e) {} } });
}, 25000).unref();
// बारी की घड़ी (सर्वर-पक्की): TURN_MS तक कुछ न हो तो बारी अपने-आप आगे
const TURN_MS = parseInt(process.env.TURN_MS || '60000', 10);
setInterval(() => {
  const n = Date.now();
  rooms.forEach((r) => { if (r.started && !r.winner && n - (r.lastAct || n) > TURN_MS && live(r).length >= 2) { r.lastAct = n; advance(r, true); } });
}, 5000).unref();
// 6 घंटे पुराने रूम / एक महीने पुराने session साफ़
setInterval(() => {
  const n = Date.now(); rooms.forEach((r, k) => { if (n - r.created > 6 * 3600e3) rooms.delete(k); });
  Object.keys(DB.sessions).forEach((t) => { if (n - DB.sessions[t].at > 30 * 86400e3) delete DB.sessions[t]; });
}, 600e3).unref();

module.exports = function attach(server) { attach2d(server); };
module.exports.handleHttp = handleHttp;
module.exports._rooms = rooms;

if (require.main === module) {
  const srv = http.createServer(handleHttp);
  attach2d(srv);
  loadRemote().finally(() => {
  try { require('./server3d')(srv); console.log('3D server attached on /ws3d'); } catch (e) { console.log('server3d.js नहीं मिला — सिर्फ़ 2D चलेगा:', e.message); }
  srv.listen(PORT, () => console.log('NKP Ludo server on', PORT, '— 2D: /ws'));
  });
}
