/* NKP LUDO 3D — online rooms server (dependency-free, Node 16+).
 *  Standalone:   node server3d.js            (PORT env, default 10000, path /ws3d)
 *  Add to an existing server:  require('./server3d')(httpServer)   -> serves ws://host/ws3d
 *  The server only: manages rooms/seats, rolls the dice (so nobody can cheat the dice),
 *  enforces whose turn it is, and relays moves. Game rules run identically in every client. */
const crypto = require('crypto');
const http = require('http');
const PATH = '/ws3d';
const rooms = new Map();           // code -> room
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(str) {
  const p = Buffer.from(str, 'utf8'), n = p.length; let h;
  if (n < 126) h = Buffer.from([0x81, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, p]);
}
function send(c, o) { try { if (c.sock && !c.sock.destroyed) c.sock.write(frame(JSON.stringify(o))); } catch (e) {} }
const GRACE = 6000;                // ms: नेट कटने के इतनी देर बाद बॉट खेलना शुरू कर देता है (खेल न रुके). सीट फिर भी वापसी के लिए रुकी रहती है
const HOLD = 30 * 60e3;            // ms: कटा हुआ खिलाड़ी इतनी देर तक अपनी सीट वापस ले सकता है
const BACKLOG_MAX = 3000;
const REPLAY = /^(dice|act|turn)$/;
function bcast(r, o) {
  r.seats.forEach(s => {
    if (!s) return;
    if (s.client) send(s.client, o);
    else if ((s.away || s.held) && REPLAY.test(o.t || '')) { if (s.backlog.length < BACKLOG_MAX) s.backlog.push(o); else s.overflow = true; }   // वापसी पर दोहराया जाएगा
  });
}
const newTok = () => crypto.randomBytes(6).toString('hex');
const conns = new Set();
function code() { let c; do { c = String(1000 + Math.floor(Math.random() * 9000)); } while (rooms.has(c)); return c; }
function pub(r) {
  return { t: 'room', code: r.code, kind: r.kind, max: r.max, host: r.host, started: r.started,
    seats: r.seats.map((s, i) => s ? { seat: i, name: s.name, bot: !!s.bot, on: !!(s.client || s.bot), away: !!s.away } : null) };
}
function onMsg(c, m) {
  let r = c.room;
  if (m.t === 'ping') return send(c, { t: 'pong' });
  if (m.t === 'create') {
    const kind = (m.kind === 'u4' || m.kind === 'u6' || m.kind === 'g6') ? m.kind : 'g6';
    const max = kind === 'u4' ? 4 : 6;
    r = { code: code(), kind, max, seats: [], host: 0, started: false, turn: 0, pending: -1, created: Date.now() };
    for (let i = 0; i < r.max; i++) r.seats.push(null);
    r.seats[0] = { name: String(m.name || 'Player').slice(0, 14), client: c, tok: newTok() };
    rooms.set(r.code, r); c.room = r; c.seat = 0;
    send(c, { t: 'joined', you: 0, tok: r.seats[0].tok }); return bcast(r, pub(r));
  }
  if (m.t === 'join') {
    const rr = rooms.get(String(m.code || '').trim());
    if (!rr) return send(c, { t: 'err', m: 'रूम नहीं मिला / Room not found' });
    if (rr.started) return send(c, { t: 'err', m: 'गेम शुरू हो चुका / Game already started' });
    const i = rr.seats.findIndex(s => !s);
    if (i < 0) return send(c, { t: 'err', m: 'रूम भरा हुआ है / Room full' });
    rr.seats[i] = { name: String(m.name || 'Player').slice(0, 14), client: c, tok: newTok() };
    c.room = rr; c.seat = i; send(c, { t: 'joined', you: i, tok: rr.seats[i].tok }); return bcast(rr, pub(rr));
  }
  if (m.t === 'rejoin') {     // phone went to sleep / network blip: take the same seat back and replay what was missed
    const rr = rooms.get(String(m.code || '').trim());
    const i = rr ? rr.seats.findIndex(s => s && s.tok && s.tok === m.tok && (!s.bot || s.held)) : -1;
    if (i < 0 || rr.seats[i].overflow) return send(c, { t: 'err', x: 'expired', m: 'सीट नहीं मिली / Seat expired' });
    const s = rr.seats[i], wasBot = !!s.bot;
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    if (rr.idleDel) { clearTimeout(rr.idleDel); rr.idleDel = null; }
    if (wasBot) { s.bot = false; s.held = false; s.name = String(s.name).replace(/ \(bot\)$/, ''); }
    if (s.client && s.client !== c) { const o = s.client; o.room = null; try { o.sock.destroy(); } catch (e) {} }
    s.client = c; s.away = 0; c.room = rr; c.seat = i;
    send(c, { t: 'joined', you: i, tok: s.tok }); send(c, pub(rr));
    const bl = s.backlog || []; s.backlog = []; bl.forEach(o => send(c, o));
    if (rr.seats.findIndex(x => x && x.client) === i && !rr.seats[rr.host].client) rr.host = i;
    bcast(rr, pub(rr)); if (rr.started) bcast(rr, { t: 'back', seat: i }); return;
  }
  if (!r) return send(c, { t: 'err', m: 'no room' });
  const me = c.seat;
  if (m.t === 'start') {
    if (me !== r.host || r.started) return;
    // empty seats -> bots (played by the host's game)
    let n = 0; r.seats.forEach(s => { if (s) n++; });
    if (n < 2 && !m.bots) return send(c, { t: 'err', m: 'कम से कम 2 खिलाड़ी चाहिए / Need 2 players' });
    for (let i = 0; i < r.max; i++) if (!r.seats[i]) r.seats[i] = { name: 'Bot ' + (i + 1), bot: true };
    r.started = true; r.turn = 0; r.pending = -1;
    bcast(r, pub(r)); return bcast(r, { t: 'start', turn: 0 });
  }
  if (!r.started) return;
  const asSeat = (m.seat !== undefined && me === r.host && r.seats[m.seat] && r.seats[m.seat].bot) ? m.seat : me; // host plays for bots
  if (m.t === 'roll') {
    if (asSeat !== r.turn || r.pending !== -1) return send(c, { t: 'err', m: 'not your turn' });
    const v = 1 + crypto.randomInt(6); r.pending = asSeat;
    return bcast(r, { t: 'dice', seat: asSeat, v });
  }
  if (m.t === 'act') {       // token move (relay)
    if (asSeat !== r.turn || r.pending !== asSeat) return;
    r.pending = -2; return bcast(r, { t: 'act', seat: asSeat, i: m.i | 0 });
  }
  if (m.t === 'turn') {      // owner reports whose turn is next (bonus turn = same seat)
    if (asSeat !== r.turn || r.pending === -1) return;
    const n = parseInt(m.n, 10); if (!(n >= 0 && n < r.max)) return;
    r.turn = n; r.pending = -1; return bcast(r, { t: 'turn', n });
  }
  if (m.t === 'over') { bcast(r, { t: 'over', fin: m.fin || [] }); setTimeout(() => rooms.delete(r.code), 60000); return; }
  if (m.t === 'chat') { const tx = String(m.m || ''); return bcast(r, { t: 'chat', seat: me, m: tx.slice(0, tx.startsWith('~ph:') ? 7000 : 80) }); }   // ~ph: = छोटी प्रोफ़ाइल फ़ोटो
  if (m.t === 'leave') return drop(c, true);
}
function drop(c, explicit) {
  const r = c.room; if (!r) return; c.room = null;
  const s = r.seats[c.seat], seat = c.seat;
  if (s && s.client !== c) return;                        // पुराना socket: सीट वापस ली जा चुकी है
  if (s) { s.client = null; if (!r.started) r.seats[seat] = null; }
  const pickHost = () => { if (r.seats[r.host] && r.seats[r.host].client) return; const n = r.seats.findIndex(x => x && x.client); if (n >= 0) r.host = n; };
  const noHumanLeft = () => {   // कोई जुड़ा नहीं: कटे हुए खिलाड़ियों के लिए कमरा कुछ देर रुका रहे
    if (r.seats.some(x => x && x.client)) return false;
    const held = r.seats.some(x => x && x.tok && (x.away || x.held));
    if (!held) { rooms.delete(r.code); return true; }
    if (!r.idleDel) r.idleDel = setTimeout(() => rooms.delete(r.code), 120000);
    return true;
  };
  if (s && r.started && !s.bot && !explicit) {            // नेट कटा: GRACE के बाद बॉट खेलेगा, पर सीट HOLD तक वापसी के लिए सुरक्षित
    s.away = Date.now(); s.backlog = []; s.overflow = false;
    pickHost();
    s.timer = setTimeout(() => {
      s.timer = null; if (s.client) return;
      s.away = 0; s.held = true; s.bot = true; s.name = s.name + ' (bot)';
      s.timer = setTimeout(() => { s.timer = null; if (s.client) return; s.held = false; s.backlog = []; s.tok = null; }, HOLD);   // हमेशा के लिए गई
      if (noHumanLeft()) return;
      pickHost();
      bcast(r, pub(r)); bcast(r, { t: 'left', seat });
    }, GRACE);
    bcast(r, pub(r)); bcast(r, { t: 'away', seat }); return;
  }
  if (s && r.started && explicit && !s.bot) { s.bot = true; s.held = false; s.tok = null; s.name = s.name + ' (bot)'; }   // खुद छोड़ा: सीट पर बॉट
  pickHost();
  if (noHumanLeft()) return;
  bcast(r, pub(r)); bcast(r, { t: 'left', seat });
}
function attach(server) {
  server.on('upgrade', (req, sock) => {
    if (!req.url || req.url.split('?')[0] !== PATH) return;      // leave other paths to the existing server
    const key = req.headers['sec-websocket-key']; if (!key) return sock.destroy();
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
      crypto.createHash('sha1').update(key + GUID).digest('base64') + '\r\n\r\n');
    const c = { sock, room: null, seat: -1, last: Date.now() }; conns.add(c); let buf = Buffer.alloc(0); let frag = [];
    sock.on('data', d => {
      c.last = Date.now(); buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 15, fin = buf[0] & 128, masked = buf[1] & 128; let len = buf[1] & 127, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (len > 65536) return sock.destroy();
        if (buf.length < off + (masked ? 4 : 0) + len) return;
        let p = buf.slice(off + (masked ? 4 : 0), off + (masked ? 4 : 0) + len);
        if (masked) { const k = buf.slice(off, off + 4); p = Buffer.from(p.map((b, i) => b ^ k[i % 4])); }
        buf = buf.slice(off + (masked ? 4 : 0) + len);
        if (op === 8) { sock.end(); return; }
        if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8A, p.length]), p])); continue; }
        if (op === 1 || op === 0) {
          frag.push(p); if (!fin) continue;
          const txt = Buffer.concat(frag).toString('utf8'); frag = [];
          try { onMsg(c, JSON.parse(txt)); } catch (e) {}
        }
      }
    });
    const gone = () => { conns.delete(c); drop(c); }; sock.on('close', gone); sock.on('error', gone);
  });
}
// dead-connection sweeper: clients ping every 25 s; silent for 50 s = gone (phone slept / no network)
setInterval(() => { const n = Date.now(); conns.forEach(c => { if (n - c.last > 50000) { try { c.sock.destroy(); } catch (e) {} } }); }, 15000).unref();
// housekeeping: delete rooms older than 6 hours
setInterval(() => { const now = Date.now(); rooms.forEach((r, k) => { if (now - r.created > 6 * 3600e3) rooms.delete(k); }); }, 600e3).unref();
module.exports = attach;
if (require.main === module) {
  const srv = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); s.end(JSON.stringify({ ok: true, status: 'awake', server: 'NKP Ludo 3D' })); });
  attach(srv); srv.listen(process.env.PORT || 10000, () => console.log('NKP 3D server on', srv.address().port, PATH));
}
