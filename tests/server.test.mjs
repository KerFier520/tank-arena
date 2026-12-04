import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { writeFile, rm } from 'node:fs/promises';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(HERE, '../server/server.mjs');

/* ---------------------------------------------------------------------- */
/*  Harness                                                              */
/* ---------------------------------------------------------------------- */
let proc = null;
let PORT = 0;

async function startServer() {
  PORT = 18000 + Math.floor(Math.random() * 3000);
  proc = spawn(process.execPath, [SERVER, '--port', String(PORT), '--quiet'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('server did not start');
}

function stopServer() {
  if (proc) {
    proc.kill();
    proc = null;
  }
}

/** A tiny client wrapper: collects messages so tests can await specific ones. */
function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    inbox.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].match(msg)) {
        waiters[i].resolve(msg);
        waiters.splice(i, 1);
      }
    }
  });
  return {
    ws,
    inbox,
    open: () => (ws.readyState === 1 ? Promise.resolve() : once(ws, 'open')),
    send: (obj) => ws.send(JSON.stringify(obj)),
    /** Wait for the first message satisfying `match`, scanning history first. */
    want(match, ms = 4000) {
      const found = inbox.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for message')), ms);
        waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
    close: () => ws.close(),
  };
}

const byType = (t) => (m) => m.t === t;

test('server: boots and reports health', async () => {
  await startServer();
  const res = await fetch(`http://127.0.0.1:${PORT}/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.rooms, 'number');
});

test('server: serves the game itself', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/index.html`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('Tank Arena'), 'index.html should be the game');

  const js = await fetch(`http://127.0.0.1:${PORT}/js/main.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') ?? '', /javascript/);
});

test('server: cannot be tricked into serving a file outside the project', async () => {
  // Plant a sentinel one level above the project and prove no traversal
  // reaches it. (Note: `/../package.json` legitimately resolves to the
  // project's own package.json — path.normalize collapses a leading `/..`,
  // which is correct behaviour, so that is not an escape.)
  const sentinel = resolve(HERE, '../../tank-arena-escape-probe.txt');
  await writeFile(sentinel, 'ESCAPED', 'utf8');
  try {
    for (const attack of [
      '/../tank-arena-escape-probe.txt',
      '/../../tank-arena-escape-probe.txt',
      '/js/../../tank-arena-escape-probe.txt',
      '/%2e%2e/tank-arena-escape-probe.txt',
      '/%2e%2e%2f%2e%2e%2ftank-arena-escape-probe.txt',
      '/..%5ctank-arena-escape-probe.txt',
    ]) {
      const res = await fetch(`http://127.0.0.1:${PORT}${attack}`);
      const body = res.ok ? await res.text() : '';
      assert.ok(!body.includes('ESCAPED'),
        `${attack} escaped the project root (status ${res.status})`);
    }
  } finally {
    await rm(sentinel, { force: true });
  }
});

test('server: directory requests are not listed', async () => {
  for (const dir of ['/js', '/js/', '/css', '/tests']) {
    const res = await fetch(`http://127.0.0.1:${PORT}${dir}`);
    assert.ok(res.status === 403 || res.status === 404,
      `${dir} returned ${res.status}; directories must not be browsable`);
  }
});

test('server: websocket handshake works and greets the client', async () => {
  const c = client();
  await c.open();
  const hello = await c.want(byType('hello'));
  assert.equal(hello.server, 'tank-arena');
  assert.ok(hello.id, 'client should get an id');
  c.close();
});

test('server: create then join puts both players in one room', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'HOST' });
  const created = await host.want(byType('created'));
  assert.equal(created.seat, 0);
  assert.match(created.code, /^[A-Z0-9]{5}$/);

  const guest = client();
  await guest.open();
  await guest.want(byType('hello'));
  guest.send({ t: 'join', code: created.code, name: 'GUEST' });
  const joined = await guest.want(byType('joined'));
  assert.equal(joined.seat, 1);
  assert.equal(joined.code, created.code);

  // both must see a two-member lobby
  const lobby = await guest.want((m) => m.t === 'lobby' && m.members?.length === 2);
  assert.deepEqual(lobby.members.map((m) => m.name), ['HOST', 'GUEST']);
  assert.equal(lobby.members[0].host, true);
  assert.equal(lobby.members[1].host, false);

  host.close();
  guest.close();
});

test('server: joining a bad code reports an error, not a crash', async () => {
  const c = client();
  await c.open();
  await c.want(byType('hello'));
  c.send({ t: 'join', code: 'ZZZZZ', name: 'X' });
  const err = await c.want(byType('error'));
  assert.match(err.msg, /房间不存在/);
  c.close();
});

test('server: codes are case-insensitive for joiners', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const guest = client();
  await guest.open();
  await guest.want(byType('hello'));
  guest.send({ t: 'join', code: code.toLowerCase(), name: 'G' });
  const joined = await guest.want(byType('joined'));
  assert.equal(joined.code, code);
  host.close();
  guest.close();
});

test('server: start is broadcast from the host to everyone else', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const guest = client();
  await guest.open();
  await guest.want(byType('hello'));
  guest.send({ t: 'join', code, name: 'G' });
  await guest.want(byType('joined'));

  host.send({ t: 'start', config: { players: 2, seed: 4242, targetScore: 5 } });
  const start = await guest.want(byType('start'));
  assert.equal(start.config.seed, 4242, 'clients must get the host seed');
  host.close();
  guest.close();
});

test('server: a client cannot forge a start', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const guest = client();
  await guest.open();
  await guest.want(byType('hello'));
  guest.send({ t: 'join', code, name: 'G' });
  await guest.want(byType('joined'));

  guest.send({ t: 'start', config: { evil: true } });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(host.inbox.some(byType('start')), false, 'host must not accept a client start');
  host.close();
  guest.close();
});

test('server: input routes to the host only, snapshots fan out', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const g1 = client();
  await g1.open();
  await g1.want(byType('hello'));
  g1.send({ t: 'join', code, name: 'G1' });
  await g1.want(byType('joined'));

  const g2 = client();
  await g2.open();
  await g2.want(byType('hello'));
  g2.send({ t: 'join', code, name: 'G2' });
  await g2.want(byType('joined'));

  // client input must reach the host, tagged with the right seat
  g1.send({ t: 'input', throttle: 1, turn: 0, fire: true, moveAngle: 1.23, moveMag: 1 });
  const got = await host.want(byType('input'));
  assert.equal(got.seat, 1);
  assert.equal(got.throttle, 1);
  assert.equal(got.fire, true);
  assert.equal(got.moveAngle, 1.23, 'touch heading must survive the relay');

  // and g2 must NOT see g1's keys
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(g2.inbox.some(byType('input')), false, 'input leaked to another client');

  // host snapshots reach every client
  host.send({ t: 'snapshot', state: { r: 0, k: [] } });
  await g1.want(byType('snapshot'));
  await g2.want(byType('snapshot'));

  host.close(); g1.close(); g2.close();
});

test('server: room caps at four players', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const guests = [];
  for (let i = 0; i < 3; i++) {
    const g = client();
    await g.open();
    await g.want(byType('hello'));
    g.send({ t: 'join', code, name: `G${i}` });
    await g.want(byType('joined'));
    guests.push(g);
  }

  const extra = client();
  await extra.open();
  await extra.want(byType('hello'));
  extra.send({ t: 'join', code, name: 'TOO_MANY' });
  const err = await extra.want(byType('error'));
  assert.match(err.msg, /已满/);

  host.close();
  for (const g of guests) g.close();
  extra.close();
});

test('server: seats are unique across the room', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const seats = [0];
  for (let i = 0; i < 3; i++) {
    const g = client();
    await g.open();
    await g.want(byType('hello'));
    g.send({ t: 'join', code, name: `G${i}` });
    const j = await g.want(byType('joined'));
    seats.push(j.seat);
  }
  assert.equal(new Set(seats).size, 4, `duplicate seats: ${seats}`);
});

test('server: host leaving promotes someone else instead of killing the room', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const guest = client();
  await guest.open();
  await guest.want(byType('hello'));
  guest.send({ t: 'join', code, name: 'G' });
  await guest.want(byType('joined'));

  host.close();
  const promoted = await guest.want(byType('hostLeft'));
  assert.ok(promoted.newHostId, 'a new host should be named');
  const lobby = await guest.want((m) => m.t === 'lobby' && m.members?.length === 1);
  assert.equal(lobby.members[0].host, true, 'the survivor becomes host');
  guest.close();
});

test('server: garbage input does not take the server down', async () => {
  const c = client();
  await c.open();
  await c.want(byType('hello'));
  c.ws.send('not json at all');
  c.ws.send('{"t":');
  c.ws.send(JSON.stringify({ t: 'nonsense', payload: 'x'.repeat(5000) }));
  c.ws.send(JSON.stringify({ noType: true }));
  c.ws.send(JSON.stringify({ t: 'input' }));         // no room
  c.ws.send(JSON.stringify({ t: 'snapshot' }));      // no room
  c.ws.send(JSON.stringify({ t: 'start' }));         // no room

  // still alive and still talking
  c.send({ t: 'ping', ts: 123 });
  const pong = await c.want(byType('pong'));
  assert.equal(pong.ts, 123);

  const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
  assert.equal(health.ok, true);
  c.close();
});

test('server: handles a payload larger than one 125-byte frame', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const guest = client();
  await guest.open();
  await guest.want(byType('hello'));
  guest.send({ t: 'join', code, name: 'G' });
  await guest.want(byType('joined'));

  // a realistic worst-case snapshot: 4 tanks plus 60 shells
  const big = {
    r: 3,
    k: [0, 1, 2, 3].map((i) => [i, 123.4, 567.8, 1.23, 2.34, 1, 7, 'gatling', 12, 0]),
    b: Array.from({ length: 60 }, (_, i) => [i * 7, i * 3, 1.1, 'c']),
    p: Array.from({ length: 3 }, (_, i) => [i * 40, i * 50, 'l']),
  };
  host.send({ t: 'snapshot', state: big });
  const got = await guest.want(byType('snapshot'));
  assert.equal(got.state.b.length, 60, 'large frame must survive intact');
  assert.equal(got.state.k.length, 4);
  assert.equal(got.state.k[0][7], 'gatling');

  host.close();
  guest.close();
});

test('server: leaving explicitly frees the seat for someone else', async () => {
  const host = client();
  await host.open();
  await host.want(byType('hello'));
  host.send({ t: 'create', name: 'H' });
  const { code } = await host.want(byType('created'));

  const g1 = client();
  await g1.open();
  await g1.want(byType('hello'));
  g1.send({ t: 'join', code, name: 'G1' });
  const first = await g1.want(byType('joined'));
  g1.send({ t: 'leave' });
  await g1.want(byType('left'));

  const g2 = client();
  await g2.open();
  await g2.want(byType('hello'));
  g2.send({ t: 'join', code, name: 'G2' });
  const second = await g2.want(byType('joined'));
  assert.equal(second.seat, first.seat, 'the vacated seat should be reused');

  host.close();
  g2.close();
});

test('server: shuts down cleanly', () => {
  stopServer();
  assert.equal(proc, null);
});
