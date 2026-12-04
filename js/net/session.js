/* =========================================================================
 *  Networking — WebRTC data channels via PeerJS, host-authoritative.
 *
 *  Why host-authoritative: the simulation is deterministic and cheap, so one
 *  peer can own the truth and broadcast snapshots.  Clients send compact
 *  input frames at 30Hz and render 20Hz snapshots with interpolation.  That
 *  keeps the code small and the result stable, at the cost of input latency
 *  equal to one round trip (fine for a maze shooter).
 *
 *  Transport
 *  ---------
 *  PeerJS (WebRTC + a public signalling server) handles NAT traversal.  When
 *  PeerJS is unavailable — offline, blocked CDN, or the same-origin
 *  BroadcastChannel case — we fall back to a same-device channel so the code
 *  path is still testable end to end.
 * ========================================================================= */

import { PLAYER_COLORS, MATCH } from '../core/constants.js';
import { startRound } from '../core/world.js';
import { createRelay, defaultRelayUrl, normaliseRelayUrl, probeRelay } from './relay.js';

const PEER_PREFIX = 'tankarena-v1-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function makeRoomCode(rng = Math.random) {
  let out = '';
  for (let i = 0; i < 5; i++) out += CODE_ALPHABET[Math.floor(rng() * CODE_ALPHABET.length)];
  return out;
}

export function createNetSession(hooks = {}) {
  const session = {
    peer: null,
    conns: new Map(),      // peerId -> DataConnection
    members: new Map(),    // peerId -> {id, name, color, host, ready, seat}
    code: null,
    isHost: false,
    world: null,
    running: false,
    lastSend: 0,
    lastSnapshot: 0,
    snapshotBuffer: [],
    localSeat: 0,
    ping: 0,
    rtts: [],
    inputSeq: 0,
    lastRemoteInputs: new Map(),
    broadcast: null,
    webrtcOk: false,
    /** 'relay' | 'webrtc' | 'local' */
    transport: null,
    relay: null,
    relayUrl: null,
    stats: { inputsIn: 0, inputsApplied: 0, inputsOut: 0, snapsOut: 0, snapsIn: 0 },
    /** host applies client inputs into tank.input */
    applyRemoteInput(payload) {
      if (!session.isHost || !session.world) return;
      const tank = session.world.tanks.find((t) => t.seat === payload.seat && t.netId === payload.netId);
      if (!tank) return;
      tank.input.throttle = payload.throttle;
      tank.input.turn = payload.turn;
      tank.input.fire = payload.fire;
      if (payload.aim !== null && payload.aim !== undefined) {
        tank.input.aim = payload.aim;
        tank.input.aimAbsolute = true;
      } else {
        tank.input.aim = null;
        tank.input.aimAbsolute = false;
      }
      tank.netInputAt = performance.now();
    },
    applySnapshot(snapshot) {
      if (session.isHost) return;
      session.stats.snapsIn++;
      session.snapshotBuffer.push({ at: performance.now(), data: snapshot });
      if (session.snapshotBuffer.length > 8) session.snapshotBuffer.shift();
    },
    attachWorld(world) {
      session.world = world;
      world.tanks.forEach((t, i) => {
        t.seat = i;
        t.netId = i === 0 ? 'host' : `c${i}`;
      });
      // Both roles must be "running": the host to broadcast snapshots, the
      // client to be allowed to ship its input frames.
      session.running = true;
    },
    leave,
  };

  /* ---- helpers ------------------------------------------------------ */
  function emitStatus(state, msg) {
    hooks.onStatus?.(state, msg);
  }

  function lobbyModel() {
    const members = Array.from(session.members.values());
    return {
      code: session.code,
      isHost: session.isHost,
      members: members.map((m, i) => ({
        ...m,
        color: PLAYER_COLORS[i % PLAYER_COLORS.length].body,
        host: m.host,
      })),
    };
  }

  function emitLobby() {
    hooks.onLobby?.(session.members.size ? lobbyModel() : null);
  }

  /* ---- relay (preferred) --------------------------------------------- */
  /**
   * Build the relay client once and keep it. Callbacks are translated into
   * the same hooks the WebRTC path uses, so main.js does not care which
   * transport is live.
   */
  function ensureRelay() {
    if (session.relay) return session.relay;
    session.relay = createRelay({
      onStatus: (kind, msg) => emitStatus(kind, msg),
      onRoom: ({ code, seat, isHost }) => {
        session.code = code;
        session.localSeat = seat;
        session.isHost = isHost;
      },
      onLobby: (lobby) => {
        session.members.clear();
        for (const m of lobby?.members ?? []) {
          session.members.set(m.id, { ...m, host: m.id === lobby.hostId || m.host });
        }
        if (lobby) {
          session.isHost = lobby.isHost;
          session.code = lobby.code;
        }
        hooks.onLobby?.(lobby);
      },
      onStart: (config) => hooks.onStart?.(config),
      onSnapshot: (state) => {
        session.stats.snapsIn++;
        session.snapshotBuffer.push({ at: performance.now(), data: state });
        if (session.snapshotBuffer.length > 8) session.snapshotBuffer.shift();
      },
      onInput: (msg) => {
        session.stats.inputsIn++;
        if (!session.world) return;
        const tank = session.world.tanks.find((t) => t.seat === msg.seat);
        if (!tank || tank.isAI) return;
        session.stats.inputsApplied++;
        tank.input.throttle = msg.throttle ?? 0;
        tank.input.turn = msg.turn ?? 0;
        tank.input.fire = !!msg.fire;
        tank.input.aim = msg.aim ?? null;
        tank.input.aimAbsolute = msg.aim !== null && msg.aim !== undefined;
        tank.input.moveAngle = msg.moveAngle ?? null;
        tank.input.moveMag = msg.moveMag ?? 0;
      },
      onError: (msg) => hooks.onError?.(msg),
      onPeerLeft: () => { /* lobby refresh follows */ },
      onHostLeft: (nowHost) => {
        session.isHost = nowHost;
        hooks.onHostLeft?.(nowHost);
      },
      onEndMatch: () => hooks.onEndMatch?.(),
      onDisconnect: () => hooks.onError?.('与服务器断开连接'),
    });
    return session.relay;
  }

  /**
   * Pick a transport. The relay is tried first because it is the only one
   * that works from a plain http:// LAN address and needs no hole punching.
   * `preferred` is whatever the player typed into the server field.
   */
  async function openTransport(preferred) {
    const candidates = [];
    if (preferred) candidates.push(normaliseRelayUrl(preferred));
    const sameOrigin = defaultRelayUrl();
    if (sameOrigin && !candidates.includes(sameOrigin)) candidates.push(sameOrigin);

    for (const url of candidates.filter(Boolean)) {
      emitStatus('wait', `正在连接服务器 ${url.replace(/^wss?:\/\//, '')} …`);
      // A quick HTTP probe first: a wrong address should fail in 2s, not 6.
      if (!(await probeRelay(url))) continue;
      try {
        await ensureRelay().connect(url);
        session.transport = 'relay';
        session.relayUrl = url;
        return 'relay';
      } catch {
        /* try the next candidate */
      }
    }
    return null;
  }

  /* ---- host ---------------------------------------------------------- */
  function hostViaRelay(name) {
    session.isHost = true;
    session.localSeat = 0;
    ensureRelay().create(name || '房主');
  }

  function joinViaRelay(code, name) {
    session.isHost = false;
    ensureRelay().join(String(code).toUpperCase().trim(), name || '玩家');
  }

  function host(name, serverAddr) {
    cleanup();
    emitStatus('wait', '正在建立房间…');

    // Relay first. It is the only transport that works from an http:// LAN
    // address and it never has to punch through NAT.
    openTransport(serverAddr).then((kind) => {
      if (kind === 'relay') {
        hostViaRelay(name);
      } else {
        if (serverAddr) {
          emitStatus('err', '连接不上这个服务器地址，已改用点对点模式');
        }
        hostViaWebrtc(name);
      }
    });
    return null;
  }

  function hostViaWebrtc(name) {
    session.transport = 'webrtc';
    const code = makeRoomCode();
    session.code = code;
    session.isHost = true;
    session.localSeat = 0;
    session.members.set('host', { id: 'host', name: name || '房主', host: true, ready: true, seat: 0 });

    const peerId = PEER_PREFIX + code;

    // Try PeerJS; if it never opens, downgrade to local-only mode.
    try {
      if (typeof window.Peer !== 'function') throw new Error('PeerJS unavailable');
      const peer = new window.Peer(peerId, { debug: 1 });
      session.peer = peer;

      const timeout = setTimeout(() => {
        if (!session.open) {
          startLocalChannel(false, { fallback: true });
        }
      }, 6000);

      peer.on('open', () => {
        session.open = true;
        clearTimeout(timeout);
        emitStatus('ok', `房间 ${code} 已开启，等待玩家加入`);
        emitLobby();
        // also listen on the same-device channel so two tabs can play
        startLocalChannel(false, { fallback: false });
      });

      peer.on('connection', (conn) => {
        const id = conn.peer;
        session.conns.set(id, conn);
        conn.on('data', (data) => onHostData(id, data));
        conn.on('close', () => {
          session.conns.delete(id);
          session.members.delete(id);
          emitLobby();
          emitStatus('ok', '有玩家离开房间');
        });
      });

      peer.on('error', (err) => {
        const type = err?.type ?? 'error';
        if (type === 'unavailable-id') {
          emitStatus('err', '房间码冲突，请重试');
        } else if (type === 'network' || type === 'server-error' || type === 'socket-error') {
          startLocalChannel(false, { fallback: true });
        } else {
          emitStatus('err', `联机错误：${type}`);
        }
      });
    } catch (err) {
      startLocalChannel(false, { fallback: true });
    }

    emitLobby();
    return code;
  }

  function onHostData(fromId, data) {
    if (!data || typeof data !== 'object') return;
    switch (data.t) {
      case 'hello': {
        const seat = findFreeSeat();
        session.members.set(fromId, {
          id: fromId,
          name: (data.name || '玩家').slice(0, 12),
          host: false,
          ready: true,
          seat,
        });
        const conn = session.conns.get(fromId);
        conn?.send({ t: 'welcome', code: session.code, seat, targetScore: MATCH.targetScore });
        broadcastLobby();
        emitStatus('ok', `${data.name || '玩家'} 加入了房间`);
        break;
      }
      case 'input':
        session.stats.inputsIn++;
        if (session.world) {
          const tank = session.world.tanks.find((t) => t.seat === data.seat);
          if (tank && !tank.isAI) {
            session.stats.inputsApplied++;
            tank.input.throttle = data.throttle;
            tank.input.turn = data.turn;
            tank.input.fire = data.fire;
            tank.input.aim = data.aim ?? null;
            tank.input.aimAbsolute = data.aim !== null && data.aim !== undefined;
            tank.input.moveAngle = data.moveAngle ?? null;
            tank.input.moveMag = data.moveMag ?? 0;
          }
        }
        break;
      case 'pong':
        session.rtts.push(data.t ?? 0);
        if (session.rtts.length > 6) session.rtts.shift();
        session.ping = session.rtts.reduce((a, b) => a + b, 0) / session.rtts.length;
        break;
      case 'startAck':
        break;
      default:
        break;
    }
  }

  function findFreeSeat() {
    const used = new Set(Array.from(session.members.values()).map((m) => m.seat));
    for (let i = 0; i < 4; i++) if (!used.has(i)) return i;
    return 0;
  }

  function broadcastLobby() {
    const model = lobbyModel();
    emitLobby();
    for (const conn of session.conns.values()) {
      try { conn.send({ t: 'lobby', lobby: model }); } catch { /* ignore */ }
    }
  }

  /* ---- client -------------------------------------------------------- */
  function join(code, name, serverAddr) {
    cleanup();
    emitStatus('wait', '正在加入房间…');
    openTransport(serverAddr).then((kind) => {
      if (kind === 'relay') {
        joinViaRelay(code, name);
      } else {
        if (serverAddr) {
          emitStatus('err', '连接不上这个服务器地址，已改用点对点模式');
        }
        joinViaWebrtc(code, name);
      }
    });
  }

  function joinViaWebrtc(code, name) {
    session.transport = 'webrtc';
    session.code = String(code).toUpperCase().trim();
    session.isHost = false;

    try {
      if (typeof window.Peer !== 'function') throw new Error('PeerJS unavailable');
      const peer = new window.Peer(undefined, { debug: 1 });
      session.peer = peer;

      peer.on('open', () => {
        const conn = peer.connect(PEER_PREFIX + session.code, { reliable: true });
        session.conns.set('host', conn);
        conn.on('open', () => {
          session.webrtcOk = true;
          emitStatus('ok', '已连接，等待房主开始');
          conn.send({ t: 'hello', name: name || '玩家' });
        });
        conn.on('data', (data) => onClientData(data));
        conn.on('close', () => emitStatus('err', '与房主的连接已断开'));
        conn.on('error', () => emitStatus('err', '连接失败'));
      });

      peer.on('error', (err) => {
        if (session.webrtcOk) return; // already playing; ignore late errors
        if (err?.type === 'peer-unavailable') {
          emitStatus('err', '房间不存在或已关闭');
        } else {
          emitStatus('err', `联机错误：${err?.type ?? 'unknown'}`);
        }
        // same-device fallback so two tabs on one machine still work
        startLocalChannel(true, { fallback: true });
      });
    } catch {
      startLocalChannel(true, { fallback: true });
    }
  }

  function onClientData(data) {
    if (!data || typeof data !== 'object') return;
    switch (data.t) {
      case 'welcome':
        session.localSeat = data.seat ?? 1;
        emitStatus('ok', '已进入房间');
        break;
      case 'lobby':
        session.members.clear();
        for (const m of data.lobby?.members ?? []) session.members.set(m.id, m);
        hooks.onLobby?.(data.lobby);
        break;
      case 'start':
        hooks.onStart?.(data.config);
        break;
      case 'snapshot':
        session.applySnapshot(data.state);
        hooks.onSnapshot?.(data.state);
        break;
      case 'pong':
        break;
      default:
        break;
    }
  }

  /* ---- same-device BroadcastChannel fallback ------------------------- */
  function startLocalChannel(asClient = false, { fallback = false } = {}) {
    if (typeof BroadcastChannel !== 'function' || !session.code) return;
    if (session.broadcast) return;
    const bc = new BroadcastChannel('tank-arena-' + session.code);
    session.broadcast = bc;
    bc.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (session.isHost) {
        if (msg.t === 'join') {
          const id = msg.id;
          if (session.members.has(id)) return;
          session.members.set(id, { id, name: msg.name || '本机玩家', host: false, ready: true, seat: findFreeSeat() });
          broadcastLobby();
        } else if (msg.t === 'input') {
          const tank = session.world?.tanks.find((t) => t.seat === msg.input.seat);
          if (tank && !tank.isAI) Object.assign(tank.input, msg.input);
        }
      } else if (msg.t === 'lobby') {
        session.members.clear();
        for (const m of msg.lobby?.members ?? []) session.members.set(m.id, m);
        hooks.onLobby?.(msg.lobby);
      } else if (msg.t === 'start') {
        hooks.onStart?.(msg.config);
      } else if (msg.t === 'snapshot') {
        hooks.onSnapshot?.(msg.state);
      }
    };
    if (asClient) {
      bc.postMessage({ t: 'join', id: 'peer-' + Math.random().toString(36).slice(2, 7), name: '本机玩家' });
    }
    // When WebRTC is alive this channel only adds same-device play, so do not
    // report a downgrade the user did not actually suffer.
    if (fallback) {
      emitStatus('warn', asClient ? '已通过本机通道连接（同设备多标签页）' : `房间 ${session.code} 已开启（仅本机多标签页）`);
    } else if (asClient) {
      emitStatus('ok', '已连接');
    }
    emitLobby();
  }

  /* ---- per-frame tick ------------------------------------------------ */
  function tick(dt) {
    if (!session.world) return;
    const now = performance.now();

    // Client: reconcile against the newest snapshot every frame.
    if (!session.isHost && session.snapshotBuffer.length) {
      const latest = session.snapshotBuffer[session.snapshotBuffer.length - 1];
      applySnapshotToWorld(session.world, latest.data, dt, session.localSeat);
      if (session.world.hardResyncRound !== undefined &&
          session.world.hardResyncRound !== session.world.round) {
        // The host moved to a new maze; rebuild ours from the same round index.
        startRound(session.world, session.world.hardResyncRound);
        delete session.world.hardResyncRound;
      }
    }

    if (session.isHost) {
      // push snapshots to clients at 20Hz
      if (now - session.lastSnapshot > 50) {
        session.lastSnapshot = now;
        const snap = serializeSnapshot(session.world);
        if (session.transport === 'relay') {
          session.relay?.send({ t: 'snapshot', state: snap });
        } else {
          for (const conn of session.conns.values()) {
            try { conn.send({ t: 'snapshot', state: snap }); } catch { /* ignore */ }
          }
          session.broadcast?.postMessage({ t: 'snapshot', state: snap });
        }
        session.stats.snapsOut++;
      }
    }
  }

  function sendInput(tank, dt) {
    if (!session.running || session.isHost || !session.world) return;
    const now = performance.now();
    if (now - session.lastSend < 33) return;
    session.lastSend = now;
    const input = {
      seat: session.localSeat,
      throttle: tank.input.throttle,
      turn: tank.input.turn,
      fire: tank.input.fire,
      aim: tank.input.aim,
      // touch players steer by absolute heading, so it has to go on the wire
      moveAngle: tank.input.moveAngle,
      moveMag: tank.input.moveMag,
    };
    if (session.transport === 'relay') {
      if (session.relay?.send({ t: 'input', ...input })) session.stats.inputsOut++;
      return;
    }
    const conn = session.conns.get('host');
    try {
      conn?.send({ t: 'input', ...input });
      session.stats.inputsOut++;
    } catch { /* ignore */ }
    session.broadcast?.postMessage({ t: 'input', input });
  }

  function hostStart(config) {
    if (!session.isHost) return;
    if (session.transport === 'relay') {
      session.relay?.start(config);
      session.running = true;
      return;
    }
    for (const conn of session.conns.values()) {
      try { conn.send({ t: 'start', config }); } catch { /* ignore */ }
    }
    session.broadcast?.postMessage({ t: 'start', config });
    session.running = true;
  }

  /* ---- teardown ------------------------------------------------------ */
  function cleanup() {
    for (const conn of session.conns.values()) {
      try { conn.close(); } catch { /* ignore */ }
    }
    session.conns.clear();
    session.members.clear();
    if (session.peer) {
      try { session.peer.destroy(); } catch { /* ignore */ }
      session.peer = null;
    }
    if (session.broadcast) {
      try { session.broadcast.close(); } catch { /* ignore */ }
      session.broadcast = null;
    }
    if (session.relay) {
      try { session.relay.close(true); } catch { /* ignore */ }
      session.relay = null;
    }
    session.transport = null;
    session.world = null;
    session.running = false;
    session.open = false;
    session.webrtcOk = false;
    session.snapshotBuffer.length = 0;
  }

  function leave() {
    cleanup();
    session.code = null;
    emitStatus('idle', '未连接');
    hooks.onLobby?.(null);
  }

  session.host = host;
  session.join = join;
  session.tick = tick;
  session.sendInput = sendInput;
  session.hostStart = hostStart;
  session.leave = leave;
  session.getPing = () => (session.transport === 'relay' ? (session.relay?.ping ?? 0) : session.ping);
  session.getTransport = () => session.transport;
  session.isConnected = () => session.conns.size > 0 || !!session.broadcast;

  return session;
}

/* ---------------------------------------------------------------------- */
/*  Wire formats                                                          */
/* ---------------------------------------------------------------------- */
/** Short wire codes; 'shield' cannot share 's' with 'shotgun'. */
const PICKUP_CODE = {
  laser: 'l', deathray: 'd', gatling: 'g', frag: 'f', homing: 'h',
  rc: 'r', mine: 'm', shotgun: 's', shield: 'e',
};

export function serializeSnapshot(world) {
  return {
    r: world.round,
    s: world.state,
    t: +world.time.toFixed(2),
    k: world.tanks.map((tank) => [
      tank.index,
      +tank.x.toFixed(1),
      +tank.y.toFixed(1),
      +tank.angle.toFixed(2),
      +tank.turret.toFixed(2),
      tank.alive ? 1 : 0,
      tank.score,
      tank.weapon === 'cannon' ? 0 : tank.weapon,
      tank.ammo === Infinity ? 0 : tank.ammo,
      tank.shield,
    ]),
    b: world.shells.slice(0, 60).map((s) => [
      +s.x.toFixed(1), +s.y.toFixed(1), +s.angle.toFixed(2), s.kind[0],
    ]),
    p: world.pickups.map((p) => [Math.round(p.x), Math.round(p.y), PICKUP_CODE[p.kind] ?? 'l']),
  };
}

/**
 * Reconcile a client world against the host snapshot.
 *
 * The client keeps simulating locally (prediction) so movement stays smooth
 * between the 20Hz updates; this pulls it back towards the truth. Remote
 * tanks snap harder than the local one, because for your own tank
 * responsiveness matters more than being pixel-exact.
 */
export function applySnapshotToWorld(world, snap, dt, localSeat = -1) {
  if (!snap || !world) return;

  // A round change is authoritative and instant: no point interpolating
  // across two different mazes.
  if (snap.r !== undefined && snap.r !== world.round) {
    world.hardResyncRound = snap.r;
    return;
  }

  const kRemote = 1 - Math.exp(-dt * 18);

  for (const row of snap.k ?? []) {
    const [i, x, y, a, tt, alive, score, weapon, ammo, shield] = row;
    const tank = world.tanks[i];
    if (!tank) continue;
    const isLocal = i === localSeat;
    const error = Math.hypot(x - tank.x, y - tank.y);

    if (isLocal) {
      /*
       * The local tank is owned by client-side prediction.
       *
       * Snapshots are always one round trip stale, so blending the local
       * tank towards them every frame fought the player's own input — it
       * felt exactly like an invisible hand shoving you back, and at the
       * arena edge it could cancel movement completely.
       *
       * So: trust prediction, and only correct when the error is big enough
       * that it is a genuine desync (respawn, wall we mispredicted, a hit we
       * did not see) rather than ordinary latency.
       */
      if (error > 120) {
        tank.x = x;          // hard resync
        tank.y = y;
        tank.angle = a;
      } else if (error > 26) {
        const k = 1 - Math.exp(-dt * 2.2);   // gentle, barely perceptible
        tank.x += (x - tank.x) * k;
        tank.y += (y - tank.y) * k;
      }
      // heading and turret stay fully local: they are pure input echo
    } else {
      // Remote tanks have no local input to respect, so track them tightly.
      if (error > 90) {
        tank.x = x;
        tank.y = y;
      } else {
        tank.x += (x - tank.x) * kRemote;
        tank.y += (y - tank.y) * kRemote;
      }
      tank.angle = a;
      tank.turret = tt;
    }
    tank.alive = !!alive;
    tank.score = score;
    tank.shield = shield ?? 0;
    if (typeof weapon === 'string') {
      tank.weapon = weapon;
      tank.ammo = ammo;
    } else if (weapon === 0) {
      tank.weapon = 'cannon';
      tank.ammo = Infinity;
    }
  }

  // Projectiles and crates are owned entirely by the host: mirror them.
  const kindOf = { c: 'cannon', g: 'gatling', s: 'shotgun', l: 'laser', f: 'frag', h: 'homing', r: 'rc' };
  world.shells = (snap.b ?? []).map(([x, y, a, kind]) => ({
    id: -1, x, y, angle: a, speed: 540, radius: 4.2,
    kind: kindOf[kind] ?? 'cannon', owner: -1, ownerIndex: -1,
    color: '#ffe9b8', dead: false, trail: [], bouncesLeft: 0, life: 9, age: 0,
  }));

  const pickKind = (c) => DROP_KEY_MAP[c] ?? 'laser';
  world.pickups = (snap.p ?? []).map(([x, y, kind], idx) => ({
    id: -1 - idx, x, y, kind: pickKind(kind), age: 0, life: 30, bob: idx, dead: false,
  }));
}

/** First-letter codes used by serializeSnapshot for pickups. */
const DROP_KEY_MAP = {
  l: 'laser', d: 'deathray', g: 'gatling', f: 'frag',
  h: 'homing', r: 'rc', m: 'mine', s: 'shotgun', e: 'shield',
};
