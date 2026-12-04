#!/usr/bin/env node
/* =========================================================================
 *  Tank Arena — self-hosted game server.
 *
 *  Does three jobs in one process, with zero npm dependencies:
 *
 *    1. Static file server for the game itself.
 *    2. WebSocket room server (RFC 6455 implemented inline — Node ships a
 *       WebSocket *client* but no server, and this project stays dependency
 *       free so `node server/server.mjs` always just runs).
 *    3. Message relay between the players in a room.
 *
 *  Why a relay instead of WebRTC hole punching:
 *
 *    * A page opened as http://192.168.x.x:8080 is NOT a secure context, so
 *      browsers refuse to create RTCPeerConnection at all. That alone kills
 *      LAN play over plain HTTP, no matter how good the NAT traversal is.
 *    * Symmetric NAT and CGNAT cannot be punched through without a TURN
 *      relay anyway.
 *    * A WebSocket to a machine both players can reach has none of those
 *      problems. The cost is one extra hop of latency, which for a maze
 *      shooter at 20Hz snapshots is not noticeable.
 *
 *  The game stays host-authoritative: this server never simulates anything,
 *  it only routes messages. `input` goes to the host, everything the host
 *  produces is fanned out to the room.
 *
 *  Usage:
 *    node server/server.mjs                 # port 8080, serves ../ and /ws
 *    node server/server.mjs --port 9000
 *    node server/server.mjs --host 0.0.0.0  # default: all interfaces
 * ========================================================================= */

import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

/* ---------------------------------------------------------------------- */
/*  CLI                                                                   */
/* ---------------------------------------------------------------------- */
function parseArgs(argv) {
  const out = { port: 8080, host: '0.0.0.0', quiet: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a === '--host' || a === '-h') out.host = argv[++i];
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--help') out.help = true;
  }
  return out;
}

const opts = parseArgs(process.argv);
if (opts.help) {
  console.log(`坦克动荡 服务器

  node server/server.mjs [选项]

  --port, -p <端口>   监听端口（默认 8080）
  --host, -h <地址>   监听地址（默认 0.0.0.0，即所有网卡）
  --quiet, -q         只打印错误
  --help              显示本帮助
`);
  process.exit(0);
}
if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
  console.error(`端口无效：${opts.port}`);
  process.exit(1);
}

const log = (...a) => { if (!opts.quiet) console.log(...a); };

/* ---------------------------------------------------------------------- */
/*  Static files                                                          */
/* ---------------------------------------------------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

async function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';

  // Containment: normalise, then verify the result is still inside ROOT.
  const target = resolve(join(ROOT, normalize(urlPath)));
  if (target !== ROOT && !target.startsWith(ROOT + (process.platform === 'win32' ? '\\' : '/'))) {
    res.writeHead(403).end('forbidden');
    return;
  }

  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      res.writeHead(403).end('forbidden');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      // The game is edited and reloaded constantly; never serve a stale module.
      'Cache-Control': 'no-cache',
    });
    createReadStream(target).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404');
  }
}

/* ---------------------------------------------------------------------- */
/*  WebSocket (RFC 6455) — minimal server implementation                   */
/* ---------------------------------------------------------------------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

/** Build a server→client frame. Server frames are never masked. */
function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '', 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, data]);
}

/**
 * Incremental frame parser. Handles 7/16/64-bit lengths, client masking and
 * fragmentation. Calls onMessage(opcode, Buffer) for each complete message.
 */
function createParser(onMessage, onClose) {
  let buf = Buffer.alloc(0);
  let fragOp = null;
  let frags = [];

  return function push(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

    for (;;) {
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < offset + 2) return;
        len = buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buf.length < offset + 8) return;
        const hi = buf.readUInt32BE(offset);
        const lo = buf.readUInt32BE(offset + 4);
        if (hi !== 0) { onClose(1009, 'frame too large'); return; }
        len = lo;
        offset += 8;
      }

      // A browser must mask; refuse anything else rather than mis-parse it.
      if (!masked) { onClose(1002, 'unmasked client frame'); return; }
      if (len > 8 * 1024 * 1024) { onClose(1009, 'frame too large'); return; }
      if (buf.length < offset + 4 + len) return;

      const mask = buf.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i & 3];
      offset += len;
      buf = buf.subarray(offset);

      if (opcode === OP.CLOSE) { onClose(1000, 'peer closed'); return; }
      if (opcode === OP.PING) { onMessage(OP.PING, payload); continue; }
      if (opcode === OP.PONG) continue;

      if (opcode === OP.CONT) {
        if (fragOp === null) { onClose(1002, 'stray continuation'); return; }
        frags.push(payload);
        if (fin) {
          onMessage(fragOp, Buffer.concat(frags));
          fragOp = null;
          frags = [];
        }
      } else if (fin) {
        onMessage(opcode, payload);
      } else {
        fragOp = opcode;
        frags = [payload];
      }
    }
  };
}

/* ---------------------------------------------------------------------- */
/*  Rooms                                                                 */
/* ---------------------------------------------------------------------- */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
const rooms = new Map();   // code -> { code, hostId, members: Map<id, client>, started }
const clients = new Map(); // id -> client

const MAX_SEATS = 4;
const ROOM_IDLE_MS = 30 * 60 * 1000;

function makeCode() {
  for (let attempt = 0; attempt < 400; attempt++) {
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

function send(client, obj) {
  if (client.dead) return;
  try {
    client.socket.write(encodeFrame(OP.TEXT, JSON.stringify(obj)));
  } catch {
    /* socket is going away; the close handler will clean up */
  }
}

function lobbyPayload(room) {
  const members = [...room.members.values()]
    .sort((a, b) => a.seat - b.seat)
    .map((c) => ({ id: c.id, name: c.name, seat: c.seat, host: c.id === room.hostId }));
  return { t: 'lobby', code: room.code, hostId: room.hostId, members };
}

function broadcastLobby(room) {
  const payload = lobbyPayload(room);
  for (const c of room.members.values()) send(c, payload);
}

function freeSeat(room) {
  const used = new Set([...room.members.values()].map((c) => c.seat));
  for (let i = 0; i < MAX_SEATS; i++) if (!used.has(i)) return i;
  return -1;
}

function leaveRoom(client, reason = 'left') {
  const room = client.room ? rooms.get(client.room) : null;
  client.room = null;
  if (!room) return;
  room.members.delete(client.id);

  if (room.members.size === 0) {
    rooms.delete(room.code);
    log(`[房间 ${room.code}] 已关闭（无人）`);
    return;
  }

  if (room.hostId === client.id) {
    // The host owned the simulation, so the match cannot continue. Promote the
    // next player so the room survives and they can start a fresh match.
    const next = [...room.members.values()].sort((a, b) => a.seat - b.seat)[0];
    room.hostId = next.id;
    room.started = false;
    for (const c of room.members.values()) {
      send(c, { t: 'hostLeft', newHostId: next.id });
    }
    log(`[房间 ${room.code}] 房主离开，${next.name} 接任`);
  } else {
    for (const c of room.members.values()) send(c, { t: 'peerLeft', id: client.id, reason });
  }
  broadcastLobby(room);
}

/* ---------------------------------------------------------------------- */
/*  Protocol                                                              */
/* ---------------------------------------------------------------------- */
function handleMessage(client, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (!msg || typeof msg.t !== 'string') return;

  switch (msg.t) {
    case 'ping':
      send(client, { t: 'pong', ts: msg.ts });
      return;

    case 'create': {
      leaveRoom(client);
      const code = makeCode();
      if (!code) { send(client, { t: 'error', msg: '房间已满，请稍后再试' }); return; }
      client.name = String(msg.name ?? '房主').slice(0, 12) || '房主';
      client.seat = 0;
      client.room = code;
      rooms.set(code, {
        code, hostId: client.id, members: new Map([[client.id, client]]),
        started: false, createdAt: Date.now(),
      });
      send(client, { t: 'created', code, seat: 0, id: client.id });
      broadcastLobby(rooms.get(code));
      log(`[房间 ${code}] 由 ${client.name} 创建`);
      return;
    }

    case 'join': {
      const code = String(msg.code ?? '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) { send(client, { t: 'error', msg: '房间不存在，请检查房间码' }); return; }
      if (room.members.size >= MAX_SEATS) { send(client, { t: 'error', msg: '房间已满（最多 4 人）' }); return; }
      if (room.started) { send(client, { t: 'error', msg: '对局已经开始了' }); return; }

      leaveRoom(client);
      const seat = freeSeat(room);
      if (seat < 0) { send(client, { t: 'error', msg: '没有空席位了' }); return; }
      client.name = String(msg.name ?? '玩家').slice(0, 12) || '玩家';
      client.seat = seat;
      client.room = code;
      room.members.set(client.id, client);
      send(client, { t: 'joined', code, seat, id: client.id, hostId: room.hostId });
      broadcastLobby(room);
      log(`[房间 ${code}] ${client.name} 加入（席位 ${seat + 1}，共 ${room.members.size} 人）`);
      return;
    }

    case 'leave':
      leaveRoom(client);
      send(client, { t: 'left' });
      return;

    case 'start': {
      const room = rooms.get(client.room);
      if (!room || room.hostId !== client.id) return;
      room.started = true;
      for (const c of room.members.values()) {
        if (c.id !== client.id) send(c, { t: 'start', config: msg.config });
      }
      log(`[房间 ${room.code}] 开局，${room.members.size} 人`);
      return;
    }

    case 'input': {
      // Client → host only. Nobody else needs to see another player's keys.
      const room = rooms.get(client.room);
      if (!room) return;
      const host = room.members.get(room.hostId);
      if (host && host !== client) send(host, { ...msg, seat: client.seat, from: client.id });
      return;
    }

    case 'snapshot': {
      // Host → everyone else.
      const room = rooms.get(client.room);
      if (!room || room.hostId !== client.id) return;
      for (const c of room.members.values()) {
        if (c.id !== client.id) send(c, msg);
      }
      return;
    }

    case 'endMatch': {
      const room = rooms.get(client.room);
      if (!room || room.hostId !== client.id) return;
      room.started = false;
      for (const c of room.members.values()) {
        if (c.id !== client.id) send(c, { t: 'endMatch' });
      }
      return;
    }

    default:
      return;
  }
}

/* ---------------------------------------------------------------------- */
/*  HTTP + upgrade                                                        */
/* ---------------------------------------------------------------------- */
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clients.size }));
    return;
  }
  serveStatic(req, res).catch(() => {
    try { res.writeHead(500).end('server error'); } catch { /* already sent */ }
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const isWs = String(req.headers.upgrade ?? '').toLowerCase() === 'websocket';
  if (!isWs || !key) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const client = {
    id: randomUUID().slice(0, 8),
    socket,
    name: '玩家',
    seat: -1,
    room: null,
    dead: false,
  };
  clients.set(client.id, client);

  const closeClient = (code, why) => {
    if (client.dead) return;
    client.dead = true;
    leaveRoom(client, why);
    clients.delete(client.id);
    try { socket.write(encodeFrame(OP.CLOSE, '')); } catch { /* ignore */ }
    try { socket.destroy(); } catch { /* ignore */ }
  };

  const parser = createParser(
    (opcode, payload) => {
      if (opcode === OP.PING) {
        try { socket.write(encodeFrame(OP.PONG, payload)); } catch { /* ignore */ }
        return;
      }
      if (opcode === OP.TEXT) handleMessage(client, payload.toString('utf8'));
    },
    (code, why) => closeClient(code, why)
  );

  socket.on('data', (chunk) => {
    try { parser(chunk); } catch (err) { closeClient(1011, String(err?.message ?? err)); }
  });
  socket.on('close', () => closeClient(1000, 'socket closed'));
  socket.on('error', () => closeClient(1006, 'socket error'));

  send(client, { t: 'hello', id: client.id, server: 'tank-arena', version: 1 });
});

/* ---- idle room sweeper ------------------------------------------------- */
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.members.size === 0 || now - room.createdAt > ROOM_IDLE_MS) {
      if (room.members.size === 0) rooms.delete(code);
    }
  }
}, 60_000).unref();

/* ---- keepalive: drop sockets that stop answering ---------------------- */
setInterval(() => {
  for (const c of clients.values()) {
    if (c.dead) continue;
    try { c.socket.write(encodeFrame(OP.PING, '')); } catch { /* ignore */ }
  }
}, 25_000).unref();

/* ---------------------------------------------------------------------- */
/*  Boot                                                                  */
/* ---------------------------------------------------------------------- */
function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${opts.port} 已被占用，换一个：node server/server.mjs --port 8081`);
  } else {
    console.error('服务器启动失败：', err.message);
  }
  process.exit(1);
});

server.listen(opts.port, opts.host, () => {
  const addrs = localAddresses();
  console.log('');
  console.log('  坦克动荡 · 服务器已启动');
  console.log('  ──────────────────────────────────────────');
  console.log(`  本机：      http://localhost:${opts.port}`);
  for (const a of addrs) {
    console.log(`  局域网：    http://${a}:${opts.port}    ← 同一 WiFi 的手机/电脑用这个`);
  }
  console.log('');
  console.log('  同一局域网的朋友打开上面的局域网地址，');
  console.log('  在「远程联机」里创建/加入房间即可，不需要打洞。');
  console.log('');
  console.log('  要让外网的朋友加入，见 README 的「公网联机」一节。');
  console.log('  按 Ctrl+C 停止。');
  console.log('');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('\n正在关闭…');
    for (const c of clients.values()) {
      try { c.socket.destroy(); } catch { /* ignore */ }
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
