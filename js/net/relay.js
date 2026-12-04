/* =========================================================================
 *  WebSocket relay transport.
 *
 *  This is the reliable path for playing with other people:
 *
 *    * It works from a plain http:// LAN address. WebRTC does not — such a
 *      page is not a secure context, so the browser refuses to create an
 *      RTCPeerConnection at all, which is why "same WiFi" used to fail.
 *    * It needs no NAT traversal, so symmetric NAT and CGNAT stop mattering.
 *
 *  The room server only routes messages (see server/server.mjs); the game
 *  stays host-authoritative exactly as before.
 * ========================================================================= */

/** Default relay endpoint for a page served by our own server. */
export function defaultRelayUrl() {
  const { protocol, host } = window.location;
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  const scheme = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${host}/ws`;
}

/**
 * Normalise whatever the user typed into a ws:// URL.
 * Accepts `192.168.1.5`, `192.168.1.5:8080`, `http://host:8080`, `ws://host/ws`.
 */
export function normaliseRelayUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `ws://${s}`;
  s = s.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
  if (!u.port && u.protocol === 'ws:') u.port = '8080';
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/ws';
  return u.toString();
}

/** Is a relay reachable at this origin? Resolves to true/false, never throws. */
export async function probeRelay(wsUrl, timeoutMs = 2500) {
  const url = normaliseRelayUrl(wsUrl);
  if (!url) return false;
  const httpUrl = url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:').replace(/\/ws$/, '/health');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(httpUrl, { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (!res.ok) return false;
    const body = await res.json();
    return body?.ok === true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------- */
export function createRelay(hooks = {}) {
  const relay = {
    ws: null,
    url: null,
    id: null,
    code: null,
    seat: -1,
    hostId: null,
    isHost: false,
    connected: false,
    members: [],
    ping: 0,
    closedByUs: false,
  };

  let pingTimer = null;

  function emit(name, ...args) {
    try {
      hooks[name]?.(...args);
    } catch (err) {
      console.error(`relay hook ${name} failed`, err);
    }
  }

  function send(obj) {
    if (!relay.ws || relay.ws.readyState !== WebSocket.OPEN) return false;
    try {
      relay.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function connect(url) {
    return new Promise((resolve, reject) => {
      const target = normaliseRelayUrl(url);
      if (!target) {
        reject(new Error('服务器地址无效'));
        return;
      }
      close(true);
      relay.closedByUs = false;
      relay.url = target;

      let ws;
      try {
        ws = new WebSocket(target);
      } catch (err) {
        reject(err);
        return;
      }
      relay.ws = ws;

      const failTimer = setTimeout(() => {
        if (!relay.connected) {
          try { ws.close(); } catch { /* ignore */ }
          reject(new Error('连接服务器超时'));
        }
      }, 6000);

      ws.onopen = () => {
        clearTimeout(failTimer);
        relay.connected = true;
        emit('onStatus', 'ok', '已连接到服务器');
        pingTimer = setInterval(() => send({ t: 'ping', ts: Date.now() }), 5000);
        resolve(relay);
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        route(msg);
      };

      ws.onerror = () => {
        clearTimeout(failTimer);
        if (!relay.connected) reject(new Error('无法连接到服务器'));
      };

      ws.onclose = () => {
        clearTimeout(failTimer);
        const wasConnected = relay.connected;
        relay.connected = false;
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = null;
        if (!relay.closedByUs && wasConnected) {
          emit('onStatus', 'err', '与服务器的连接已断开');
          emit('onDisconnect');
        }
      };
    });
  }

  function route(msg) {
    switch (msg.t) {
      case 'hello':
        relay.id = msg.id;
        break;

      case 'created':
        relay.code = msg.code;
        relay.seat = msg.seat;
        relay.isHost = true;
        relay.hostId = msg.id;
        emit('onStatus', 'ok', `房间 ${msg.code} 已开启，等待玩家加入`);
        emit('onRoom', { code: msg.code, seat: msg.seat, isHost: true });
        break;

      case 'joined':
        relay.code = msg.code;
        relay.seat = msg.seat;
        relay.isHost = false;
        relay.hostId = msg.hostId;
        emit('onStatus', 'ok', '已进入房间，等待房主开始');
        emit('onRoom', { code: msg.code, seat: msg.seat, isHost: false });
        break;

      case 'lobby':
        relay.members = msg.members ?? [];
        relay.hostId = msg.hostId;
        relay.isHost = relay.id === msg.hostId;
        emit('onLobby', {
          code: msg.code,
          isHost: relay.isHost,
          members: relay.members,
        });
        break;

      case 'start':
        emit('onStart', msg.config);
        break;

      case 'snapshot':
        emit('onSnapshot', msg.state);
        break;

      case 'input':
        emit('onInput', msg);
        break;

      case 'endMatch':
        emit('onEndMatch');
        break;

      case 'peerLeft':
        emit('onPeerLeft', msg.id);
        emit('onStatus', 'warn', '有玩家离开了房间');
        break;

      case 'hostLeft':
        relay.hostId = msg.newHostId;
        relay.isHost = relay.id === msg.newHostId;
        emit('onHostLeft', relay.isHost);
        emit('onStatus', 'warn', relay.isHost ? '原房主离开，你成为新房主' : '房主离开了，本局结束');
        break;

      case 'pong':
        if (msg.ts) relay.ping = Date.now() - msg.ts;
        break;

      case 'error':
        emit('onStatus', 'err', msg.msg ?? '服务器返回错误');
        emit('onError', msg.msg ?? '服务器返回错误');
        break;

      case 'left':
        relay.code = null;
        relay.seat = -1;
        emit('onLobby', null);
        break;

      default:
        break;
    }
  }

  function close(silent = false) {
    relay.closedByUs = true;
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    if (relay.ws) {
      try { relay.ws.close(); } catch { /* ignore */ }
    }
    relay.ws = null;
    relay.connected = false;
    relay.code = null;
    relay.seat = -1;
    relay.isHost = false;
    relay.members = [];
    if (!silent) emit('onLobby', null);
  }

  relay.connect = connect;
  relay.send = send;
  relay.close = close;
  relay.create = (name) => send({ t: 'create', name });
  relay.join = (code, name) => send({ t: 'join', code, name });
  relay.start = (config) => send({ t: 'start', config });
  relay.leave = () => send({ t: 'leave' });
  relay.isOpen = () => relay.connected;

  return relay;
}
