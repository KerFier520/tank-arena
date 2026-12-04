/* =========================================================================
 *  Tank Arena — application shell.
 *  Owns: routing between menu/game, the fixed-step loop, HUD, overlays,
 *  touch controller lifecycle, and the online session hand-off.
 * ========================================================================= */

import {
  WORLD, WEAPONS, PLAYER_NAMES, PLAYER_COLORS, DROP_TABLE,
} from './core/constants.js';
import { createWorld, stepWorld, rankPlayers } from './core/world.js';
import { attachBrain, updateBrain } from './ai/brain.js';
import { traceShot } from './ai/ballistics.js';
import { createRenderer, resizeRenderer, drawFrame, drawWeaponGlyph, VIEW } from './render/renderer.js';
import { createFx, consumeEvents, drawFx } from './render/fx.js';
import { unlockAudio, setMuted, startMusic, stopMusic, SFX } from './render/audio.js';
import {
  createInput, bindKeyboard, bindMouse, sampleInputs, createTouchController, prefersTouch,
} from './ui/input.js';
import { createNetSession } from './net/session.js';
import { defaultRelayUrl, normaliseRelayUrl, probeRelay } from './net/relay.js';

/* ---------------------------------------------------------------------- */
/*  DOM refs                                                              */
/* ---------------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);
const dom = {
  stage: $('stage'),
  canvas: $('game'),
  menu: $('menu'),
  hud: $('hud'),
  hudScore: $('hudScore'),
  hudRound: $('hudRound'),
  hudTimer: $('hudTimer'),
  hudWeapon: $('hudWeapon'),
  killFeed: $('killFeed'),
  banner: $('banner'),
  pauseOverlay: $('pauseOverlay'),
  resultOverlay: $('resultOverlay'),
  resultTitle: $('resultTitle'),
  resultTable: $('resultTable'),
  setupPane: $('setupPane'),
  howtoPane: $('howtoPane'),
  onlinePane: $('onlinePane'),
  modeList: $('modeList'),
  setupTitle: $('setupTitle'),
  playerCount: $('playerCount'),
  difficulty: $('difficulty'),
  seats: $('seats'),
  seatsField: $('seatsField'),
  difficultyField: $('difficultyField'),
  targetScore: $('targetScore'),
  optPickups: $('optPickups'),
  optSound: $('optSound'),
  optShake: $('optShake'),
  optMouse: $('optMouse'),
  btnStart: $('btnStart'),
  setupHint: $('setupHint'),
  setupBack: $('setupBack'),
  howtoBack: $('howtoBack'),
  onlineBack: $('onlineBack'),
  itemList: $('itemList'),
  toast: $('toast'),
  pauseInfo: $('pauseInfo'),
};

/* ---------------------------------------------------------------------- */
/*  App state                                                             */
/* ---------------------------------------------------------------------- */
const app = {
  renderer: null,
  input: null,
  touch: null,
  fx: createFx(),
  world: null,
  mode: 'solo',
  running: false,
  paused: false,
  raf: 0,
  lastTime: 0,
  acc: 0,
  settings: {
    players: 2,
    difficulty: 'normal',
    targetScore: 5,
    pickups: true,
    sound: true,
    shake: true,
    mouseControl: false,
    seats: [],
  },
  net: null,
  netRole: null,
  countdownShown: -1,
  hudDirty: true,
  lastFeedKey: undefined,
  mouseSeat: -1,
  bannerTimer: 0,
  quality: 1,
  loopBudget: 0,
};

/* ---------------------------------------------------------------------- */
/*  Boot                                                                  */
/* ---------------------------------------------------------------------- */
function boot() {
  app.renderer = createRenderer(dom.canvas);
  app.input = createInput();
  app.net = createNetSession({
    onStatus: setNetStatus,
    onLobby: renderLobby,
    onStart: beginOnlineMatch,
    onError: (msg) => toast(msg),
    onRemoteInput: handleRemoteInput,
    onSnapshot: handleSnapshot,
  });

  bindKeyboard(app.input, window);
  bindMouse(app.input, dom.canvas, VIEW);
  app.input.onPause = togglePause;
  app.input.onMute = toggleMute;
  app.input.onAny = () => unlockAudio();

  app.touch = createTouchController(dom.stage, { seatCount: 1 });
  app.touch.setActive(false);

  bindMenu();
  buildSeatRows();
  buildItemList();
  updateVersionTag();

  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', () => setTimeout(onResize, 120));
  document.addEventListener('visibilitychange', () => {
    // Auto-pause is for local play only. In an online match the host keeps
    // simulating, so pausing one peer would just desync and then strand it
    // behind a dialog it never asked for.
    if (app.netRole) return;
    if (document.hidden && app.running && !app.paused) togglePause();
  });
  onResize();
  requestAnimationFrame(loop);
}

function updateVersionTag() {
  const tag = $('versionTag');
  if (tag) tag.textContent = prefersTouch() ? 'TOUCH' : 'v1.0';
}

function onResize() {
  resizeRenderer(app.renderer);
  if (app.touch) {
    const n = app.touch.state.seatCount;
    app.touch.setSeatCount(n);
  }
}

/* ---------------------------------------------------------------------- */
/*  Menu wiring                                                          */
/* ---------------------------------------------------------------------- */
function bindMenu() {
  dom.modeList.addEventListener('click', (e) => {
    const card = e.target.closest('[data-mode]');
    if (!card) return;
    unlockAudio();
    SFX.ui();
    const mode = card.dataset.mode;
    if (mode === 'howto') {
      openPane(dom.howtoPane, '操作与规则');
      return;
    }
    if (mode === 'online') {
      openPane(dom.onlinePane, '远程联机');
      return;
    }
    app.mode = mode;
    openSetup(mode);
  });

  $('setupBack').addEventListener('click', closePanes);
  $('howtoBack').addEventListener('click', closePanes);
  $('onlineBack').addEventListener('click', closePanes);

  dom.playerCount.addEventListener('click', (e) => {
    const b = e.target.closest('[data-n]');
    if (!b) return;
    setSeg(dom.playerCount, b);
    app.settings.players = Number(b.dataset.n);
    buildSeatRows();
    refreshHint();
  });

  dom.difficulty.addEventListener('click', (e) => {
    const b = e.target.closest('[data-d]');
    if (!b) return;
    setSeg(dom.difficulty, b);
    app.settings.difficulty = b.dataset.d;
    refreshHint();
  });

  dom.targetScore.addEventListener('click', (e) => {
    const b = e.target.closest('[data-s]');
    if (!b) return;
    setSeg(dom.targetScore, b);
    // 0 means endless: use a sentinel the match-end check can never reach.
    const raw = Number(b.dataset.s);
    app.settings.targetScore = raw === 0 ? Infinity : raw;
  });

  dom.optPickups.addEventListener('change', () => { app.settings.pickups = dom.optPickups.checked; });
  dom.optSound.addEventListener('change', () => {
    app.settings.sound = dom.optSound.checked;
    setMuted(!app.settings.sound);
    if (app.settings.sound) startMusic(); else stopMusic();
  });
  dom.optShake.addEventListener('change', () => { app.settings.shake = dom.optShake.checked; });
  dom.optMouse?.addEventListener('change', () => {
    app.settings.mouseControl = dom.optMouse.checked;
  });

  dom.btnStart.addEventListener('click', () => {
    unlockAudio();
    SFX.ui();
    startMatch();
  });

  // pause / result buttons
  dom.pauseOverlay.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'resume') togglePause();
    if (act === 'restart') { app.paused = false; dom.pauseOverlay.hidden = true; startMatch(); }
    if (act === 'quit') quitToMenu();
  });
  dom.resultOverlay.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'again') { dom.resultOverlay.hidden = true; startMatch(); }
    if (act === 'quit') quitToMenu();
  });

  $('btnPause').addEventListener('click', togglePause);
  $('btnMute').addEventListener('click', toggleMute);
  $('btnFull').addEventListener('click', () => {
    const el = document.documentElement;
    if (!document.fullscreenElement) el.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.();
  });

  /* ---- online pane ---------------------------------------------- */
  $('btnHost')?.addEventListener('click', () => {
    unlockAudio();
    const name = ($('hostName')?.value || '').trim() || '房主';
    const addr = ($('serverAddr')?.value || '').trim();
    app.net.host(name, addr);
    app.netRole = 'host';
  });

  $('btnJoin')?.addEventListener('click', () => {
    unlockAudio();
    const code = ($('joinCode')?.value || '').trim().toUpperCase();
    if (code.length < 4) { toast('请输入完整房间码'); return; }
    const name = ($('hostName')?.value || '').trim() || '玩家';
    const addr = ($('serverAddr')?.value || '').trim();
    app.net.join(code, name, addr);
    app.netRole = 'client';
  });

  $('btnCopyCode')?.addEventListener('click', async () => {
    const code = $('roomCode')?.textContent || '';
    try {
      await navigator.clipboard.writeText(code);
      toast('房间码已复制');
    } catch {
      toast(`房间码：${code}`);
    }
  });

  $('btnLobbyStart')?.addEventListener('click', () => {
    if (!app.net.isHost) return;
    const humanCount = app.net.members.size;
    const players = Math.min(4, Math.max(2, humanCount));
    const seats = [];
    for (let i = 0; i < players; i++) {
      const member = Array.from(app.net.members.values())[i];
      seats.push({
        name: member?.name ?? `P${i + 1}`,
        type: i < humanCount ? 'human' : 'ai',
        difficulty: app.settings.difficulty,
      });
    }
    const config = {
      players,
      targetScore: app.settings.targetScore,
      pickups: app.settings.pickups,
      seats,
      seed: (Math.random() * 0xffffffff) >>> 0,
    };
    app.net.hostStart(config);
    beginOnlineMatch(config);
  });

  $('btnTestServer')?.addEventListener('click', async () => {
    const raw = ($('serverAddr')?.value || '').trim() || defaultRelayUrl();
    if (!raw) { toast('请输入服务器地址'); return; }
    const url = normaliseRelayUrl(raw);
    if (!url) { setNetStatus('err', '地址格式不对'); return; }
    setNetStatus('wait', `正在测试 ${url} …`);
    const ok = await probeRelay(url);
    setNetStatus(ok ? 'ok' : 'err',
      ok ? `服务器可用：${url}` : `连不上 ${url}（服务器没启动？端口不对？防火墙？）`);
  });

  $('btnLobbyLeave')?.addEventListener('click', () => {
    app.net.leave();
    app.netRole = null;
  });

  // number keys jump to modes
  window.addEventListener('keydown', (e) => {
    if (app.running) return;
    if (dom.menu.hidden) return;
    const map = { Digit1: 'solo', Digit2: 'local', Digit3: 'online', Digit4: 'howto' };
    const mode = map[e.code];
    if (!mode) return;
    if (mode === 'howto') openPane(dom.howtoPane, '操作与规则');
    else if (mode === 'online') openPane(dom.onlinePane, '远程联机');
    else { app.mode = mode; openSetup(mode); }
  });
}

function setSeg(container, btn) {
  container.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
}

function openPane(pane, title) {
  dom.setupPane.hidden = true;
  dom.howtoPane.hidden = true;
  dom.onlinePane.hidden = true;
  pane.hidden = false;
  dom.modeList.style.display = 'none';
  if (title && pane === dom.setupPane) dom.setupTitle.textContent = title;
}

function closePanes() {
  dom.setupPane.hidden = true;
  dom.howtoPane.hidden = true;
  dom.onlinePane.hidden = true;
  dom.modeList.style.display = '';
}

function openSetup(mode) {
  openPane(dom.setupPane, mode === 'solo' ? '单人挑战' : '本地对战');
  dom.difficultyField.style.display = '';
  dom.seatsField.style.display = '';
  buildSeatRows();
  refreshHint();
}

function buildSeatRows() {
  const n = app.settings.players;
  const isSolo = app.mode === 'solo';
  const prev = app.settings.seats ?? [];
  const modeChanged = app.settings.seatMode !== app.mode;
  if (prev.length !== n || modeChanged) {
    app.settings.seatMode = app.mode;
    app.settings.seats = Array.from({ length: n }, (_, i) => {
      // Switching mode resets to that mode's defaults — carrying a bot seat
      // over from a solo run would make local multiplayer open with a bot.
      // Within the same mode, keep whatever the player already picked.
      const keep = !modeChanged ? prev[i]?.type : undefined;
      return {
        name: PLAYER_NAMES[i],
        // Couch multiplayer is all-human by default; swapping a seat to a bot
        // is an explicit choice.
        type: isSolo ? (i === 0 ? 'human' : 'ai') : (keep ?? 'human'),
      };
    });
  }
  // in solo mode only seat 0 may be human
  if (isSolo) {
    for (let i = 1; i < n; i++) app.settings.seats[i].type = 'ai';
  }
  dom.seats.innerHTML = '';
  for (let i = 0; i < n; i++) {
    const seat = app.settings.seats[i];
    const row = document.createElement('div');
    row.className = 'seat';
    const color = PLAYER_COLORS[i];
    row.innerHTML = `
      <span class="idx" style="background:${color.body};color:#0a0c12">${i + 1}</span>
      <span class="nm">${seat.name}</span>
      <span class="role">
        <button data-i="${i}" data-t="human" class="${seat.type === 'human' ? 'on' : ''}" ${isSolo && i > 0 ? 'disabled' : ''}>玩家</button>
        <button data-i="${i}" data-t="ai" class="${seat.type === 'ai' ? 'on' : ''}" ${isSolo && i === 0 ? 'disabled' : ''}>电脑</button>
      </span>`;
    dom.seats.appendChild(row);
  }
  dom.seats.onclick = (e) => {
    const b = e.target.closest('[data-t]');
    if (!b || b.disabled) return;
    const i = Number(b.dataset.i);
    app.settings.seats[i].type = b.dataset.t;
    buildSeatRows();
    refreshHint();
  };
}

function refreshHint() {
  const n = app.settings.players;
  const humans = app.settings.seats.filter((s) => s.type === 'human').length;
  if (app.mode === 'solo') {
    dom.setupHint.textContent = `你对抗 ${n - 1} 个${difficultyName(app.settings.difficulty)}电脑。难度越高，电脑越会算反弹弹道、越会走位躲子弹。`;
  } else {
    dom.setupHint.textContent = `${humans} 名玩家同屏：P1 用 W A S D + F，P2 用方向键 + M，P3 用 Y G H J + T，P4 用小键盘。触屏设备会显示双摇杆。`;
  }
}

function difficultyName(d) {
  return { easy: '新兵', normal: '老兵', hard: '精锐', insane: '疯狂' }[d] ?? d;
}

function buildItemList() {
  if (!dom.itemList) return;
  dom.itemList.innerHTML = '';
  for (const key of DROP_TABLE) {
    const w = WEAPONS[key];
    const card = document.createElement('div');
    card.className = 'item';
    const cv = document.createElement('canvas');
    cv.width = 34;
    cv.height = 34;
    const c = cv.getContext('2d');
    c.translate(17, 17);
    drawWeaponGlyph(c, w, 0, 0, 12);
    const text = document.createElement('div');
    text.innerHTML = `<div class="t" style="color:${w.color}">${w.name}</div><div class="d">${w.hint}</div>`;
    card.append(cv, text);
    dom.itemList.appendChild(card);
  }
}

/* ---------------------------------------------------------------------- */
/*  Match lifecycle                                                       */
/* ---------------------------------------------------------------------- */
function startMatch(opts = {}) {
  closePanes();
  dom.menu.hidden = true;
  dom.resultOverlay.hidden = true;
  dom.pauseOverlay.hidden = true;
  dom.hud.hidden = false;
  app.fx = createFx();
  app.paused = false;
  app.countdownShown = -1;
  app.bannerTimer = 0;
  app.lastFeedKey = undefined;

  const specs = app.settings.seats.map((s) => ({
    type: s.type,
    difficulty: app.settings.difficulty,
    name: s.name,
  }));

  const world = createWorld({
    seed: opts.seed ?? ((Math.random() * 0xffffffff) >>> 0),
    players: app.settings.players,
    playerSpecs: specs,
    pickupsEnabled: app.settings.pickups,
    targetScore: app.settings.targetScore,
  });

  world.tanks.forEach((tank) => {
    if (tank.isAI) attachBrain(tank, app.settings.difficulty, world.seed);
  });

  app.world = world;
  app.running = true;
  app.acc = 0;
  app.lastTime = performance.now();

  const humanSeats = world.tanks.filter((t) => !t.isAI).length;
  const touchable = prefersTouch();
  if (app.touch) {
    const seatCount = app.mode === 'local' && humanSeats > 1 ? humanSeats : 1;
    app.touch.setSeatCount(Math.min(4, Math.max(1, seatCount)));
    app.touch.setActive(touchable);
  }

  if (app.settings.sound) startMusic();
  refreshHud(true);
  showBanner('准备', '3');
}

function quitToMenu() {
  app.running = false;
  app.paused = false;
  app.world = null;
  dom.hud.hidden = true;
  dom.pauseOverlay.hidden = true;
  dom.resultOverlay.hidden = true;
  dom.menu.hidden = false;
  dom.banner.hidden = true;
  app.touch?.setActive(false);
  closePanes();
  stopMusic();
  if (app.net) app.net.leave();
}

function togglePause() {
  if (!app.running) return;
  if (app.world?.state === 'matchOver') return;
  app.paused = !app.paused;
  dom.pauseOverlay.hidden = !app.paused;
  if (app.paused) {
    renderPauseInfo();
    dom.hud.style.opacity = '0.35';
  } else {
    dom.hud.style.opacity = '';
    app.lastTime = performance.now();
  }
}

function renderPauseInfo() {
  const w = app.world;
  if (!w) return;
  dom.pauseInfo.textContent = `回合 ${w.round + 1} · 目标 ${w.targetScore} 分 · 迷宫 #${(w.roundSeed % 9973).toString().padStart(4, '0')}`;
}

function toggleMute() {
  app.settings.sound = !app.settings.sound;
  dom.optSound.checked = app.settings.sound;
  setMuted(!app.settings.sound);
  if (app.settings.sound) startMusic(); else stopMusic();
}

/* ---------------------------------------------------------------------- */
/*  Main loop                                                             */
/* ---------------------------------------------------------------------- */
function loop(now) {
  app.raf = requestAnimationFrame(loop);
  const dt = Math.min(0.1, (now - app.lastTime) / 1000 || 0);
  app.lastTime = now;

  if (!app.running || !app.world) {
    // idle menu background: nothing to simulate
    return;
  }

  if (!app.paused) {
    const world = app.world;

    // gather human input
    const touchSeats = app.touch && app.touch.state.active ? app.touch.sample() : [];
    // Online: this device drives exactly one seat and always uses the main keys.
    const localSeat = app.netRole ? (app.net?.localSeat ?? 0) : -1;
    const mouseSeat = app.settings.mouseControl
      ? (localSeat >= 0 ? localSeat : firstHumanSeat(world))
      : -1;
    sampleInputs(app.input, world, { touchSeats, localSeat, mouseSeat });

    // AI
    if (world.state === 'playing' || world.state === 'countdown') {
      for (const tank of world.tanks) {
        if (tank.isAI && tank.alive && tank.bot) updateBrain(world, tank, dt);
      }
    }

    // network: hosts broadcast snapshots, clients ship their input
    if (app.net) {
      app.net.tick(dt);
      const myTank = world.tanks[app.net.localSeat];
      if (myTank && !app.net.isHost) app.net.sendInput(myTank, dt);
      if (app.net.isHost) world.tanks.forEach((t) => { t.netId = t.netId ?? 'host'; });
    }

    // fixed timestep
    app.acc += dt;
    const step = WORLD.dt;
    let guard = 0;
    const maxSteps = Math.max(1, Math.ceil(0.05 / step));
    while (app.acc >= step && guard++ < maxSteps) {
      stepWorld(world, step);
      app.acc -= step;
    }

    consumeEvents(app.fx, world, app.settings.sound);
  }

  // presentation
  const sight = computeLaserSight(app.world);
  drawFrame(app.renderer, app.world, dt, { laserSight: sight });
  drawFxOverlay(app.world);
  updateHud(dt);
  updateBanner(dt);
}

/** Seat index of the first human tank, or -1. */
function firstHumanSeat(world) {
  const t = world.tanks.find((x) => !x.isAI);
  return t ? t.index : -1;
}

function drawFxOverlay(world) {
  const ctx = app.renderer.ctx;
  ctx.save();
  ctx.scale(app.renderer.dpr, app.renderer.dpr);
  // convert to arena space
  ctx.translate(VIEW_X(), VIEW_Y());
  ctx.scale(VIEW_S(), VIEW_S());
  drawFx(ctx, app.fx, world);
  ctx.restore();
}

/* renderer exports VIEW through a live object — keep accessors tiny */
const VIEW_X = () => VIEW.offsetX + app.renderer.shakeX;
const VIEW_Y = () => VIEW.offsetY + app.renderer.shakeY;
const VIEW_S = () => VIEW.scale;

/* ---------------------------------------------------------------------- */
/*  Laser sight for the human with the laser weapon                       */
/* ---------------------------------------------------------------------- */
function computeLaserSight(world) {
  if (world.state !== 'playing' && world.state !== 'countdown') return null;
  for (const tank of world.tanks) {
    if (tank.isAI || !tank.alive) continue;
    if (tank.weapon !== 'laser') continue;
    const targets = world.tanks
      .filter((t) => t !== tank && t.alive)
      .map((t) => ({ id: t.id, x: t.x, y: t.y }));
    const res = traceShot(world.maze, tank.x, tank.y, tank.turret, {
      bounces: 5,
      maxLength: 2400,
      targets,
      ignoreOwner: tank.id,
    });
    return { points: res.points, color: WEAPONS.laser.color };
  }
  return null;
}

/* ---------------------------------------------------------------------- */
/*  HUD                                                                   */
/* ---------------------------------------------------------------------- */
function refreshHud(force = false) {
  const world = app.world;
  if (!world) return;
  dom.hudScore.innerHTML = '';
  for (const tank of world.tanks) {
    const chip = document.createElement('div');
    chip.className = 'score-chip' + (tank.alive ? '' : ' dead');
    chip.style.color = tank.color.body;
    const wpn = tank.weapon !== 'cannon' ? WEAPONS[tank.weapon].name : '';
    chip.innerHTML = `
      <span class="dotc"></span>
      <span class="nm" style="color:${tank.color.light}">${tank.name}${tank.isAI ? ' <span style="opacity:.5">AI</span>' : ''}</span>
      <span class="pt">${tank.score}</span>
      ${wpn ? `<span class="wpn">${wpn}</span>` : ''}`;
    dom.hudScore.appendChild(chip);
  }
  dom.hudRound.textContent = Number.isFinite(world.targetScore)
    ? `ROUND ${world.round + 1} · 首达 ${world.targetScore} 分`
    : `ROUND ${world.round + 1} · 无尽`;
}

let hudTick = 0;
function updateHud(dt) {
  const world = app.world;
  if (!world) return;
  hudTick += dt;
  if (hudTick > 0.1) {
    hudTick = 0;
    refreshHud();
    dom.hudTimer.textContent = world.state === 'playing'
      ? `${world.roundTime.toFixed(1)}s`
      : world.state === 'countdown' ? '准备中' : '';
    // weapon banner
    const me = world.tanks.find((t) => !t.isAI);
    if (me && me.weapon !== 'cannon') {
      const w = WEAPONS[me.weapon];
      const max = w.ammo === Infinity ? 1 : w.ammo;
      dom.hudWeapon.hidden = false;
      dom.hudWeapon.innerHTML = `
        <span class="wname" style="color:${w.color}">${w.name}</span>
        <span class="bar"><i style="width:${(me.ammo / max) * 100}%"></i></span>
        <span class="wammo">${me.ammo}</span>`;
    } else {
      dom.hudWeapon.hidden = true;
    }
    // Kill feed. Rebuilding this every 100ms restarted the CSS entrance
    // animation on every entry, which read as a permanent strobe. Only touch
    // the DOM when the content actually changed, and only mark genuinely new
    // rows as .fresh.
    const feedKey = world.killFeed.slice(0, 4).map((k) => `${k.killer}>${k.victim}`).join('|');
    if (feedKey !== app.lastFeedKey) {
      const isFirstRender = app.lastFeedKey === undefined;
      app.lastFeedKey = feedKey;
      dom.killFeed.innerHTML = world.killFeed
        .slice(0, 4)
        .map((k, i) => {
          const fresh = !isFirstRender && i === 0 ? ' fresh' : '';
          const body = k.suicide
            ? `<b>${k.victim}</b> 自杀`
            : `<b>${k.killer}</b> 击毁 <b>${k.victim}</b>`;
          return `<div class="kf${fresh}">${body}</div>`;
        })
        .join('');
    }
  }

  if (world.state === 'matchOver' && dom.resultOverlay.hidden) {
    showResult();
  }
}

/* ---------------------------------------------------------------------- */
/*  Banner + result                                                       */
/* ---------------------------------------------------------------------- */
function showBanner(main, sub) {
  dom.banner.hidden = false;
  dom.banner.querySelector('.banner-main').textContent = main;
  dom.banner.querySelector('.banner-sub').textContent = sub ?? '';
  app.bannerTimer = 1.1;
}

function updateBanner(dt) {
  const world = app.world;
  if (!world) return;

  if (world.state === 'countdown') {
    const n = Math.ceil(world.countdown);
    if (n !== app.countdownShown) {
      app.countdownShown = n;
      if (n > 0) {
        showBanner(String(n), '准备');
        if (app.settings.sound) SFX.countdown(n);
        app.bannerTimer = 0.85;
      }
    }
  } else if (world.state === 'playing') {
    if (app.countdownShown > 0 || app.countdownShown === 0) {
      app.countdownShown = -1;
      showBanner('开战', 'FIGHT');
      app.bannerTimer = 0.7;
    }
  } else if (world.state === 'roundOver' && world.winner) {
    if (dom.banner.hidden) {
      showBanner(`${world.winner.name} +1`, '本回合结束');
      app.bannerTimer = 1.4;
    }
  }

  if (app.bannerTimer > 0) {
    app.bannerTimer -= dt;
    if (app.bannerTimer <= 0) dom.banner.hidden = true;
  }
}

function showResult() {
  const world = app.world;
  const ranked = rankPlayers(world);
  const champion = ranked[0];
  dom.resultTitle.textContent = champion.isAI
    ? `电脑「${champion.name}」获胜`
    : `${champion.name} 获胜`;
  dom.resultTable.innerHTML = `
    <div class="result-head"><span></span><span>玩家</span><span>分数</span><span>击杀</span><span>死亡</span></div>
    ${ranked.map((t, i) => `
      <div class="result-row ${i === 0 ? 'win' : ''}">
        <span class="rank">${i + 1}</span>
        <span class="who"><span class="sw" style="background:${t.color.body}"></span>${t.name}${t.isAI ? ' <span style="opacity:.45;font-size:10px">AI</span>' : ''}</span>
        <span class="num">${t.score}</span>
        <span class="num">${t.kills}</span>
        <span class="num">${t.deaths}</span>
      </div>`).join('')}`;
  dom.resultOverlay.hidden = false;
  if (app.settings.sound) SFX.win();
  app.touch?.setActive(false);
}

/* ---------------------------------------------------------------------- */
/*  Toast                                                                 */
/* ---------------------------------------------------------------------- */
let toastTimer = 0;
function toast(msg) {
  dom.toast.textContent = msg;
  dom.toast.hidden = false;
  requestAnimationFrame(() => dom.toast.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.remove('show');
    setTimeout(() => { dom.toast.hidden = true; }, 220);
  }, 2600);
}

/* ---------------------------------------------------------------------- */
/*  Online (host = authority)                                             */
/* ---------------------------------------------------------------------- */
function setNetStatus(state, msg) {
  const el = $('netStatus');
  if (!el) return;
  el.textContent = msg;
  el.className = 'net-status' + (state === 'ok' ? ' ok' : state === 'err' ? ' err' : '');
}

function renderLobby(lobby) {
  if (app.net) app.net._lobby = lobby;
  const el = $('lobby');
  const code = $('roomCode');
  if (!lobby) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  code.textContent = lobby.code ?? '------';
  const list = $('lobbyList');
  list.innerHTML = (lobby.members ?? []).map((m) => `
    <li>
      <span class="sw" style="width:9px;height:9px;border-radius:2px;background:${m.color}"></span>
      ${m.name}
      <span class="tag2">${m.host ? 'HOST' : m.ready ? 'READY' : '...'}</span>
    </li>`).join('');
  $('btnLobbyStart').disabled = !(lobby.isHost && (lobby.members?.length ?? 0) >= 2);
}

function beginOnlineMatch(config) {
  // host sends the authoritative match config; clients mirror it
  app.settings.players = Math.min(4, Math.max(2, config.players));
  app.settings.targetScore = config.targetScore;
  app.settings.pickups = config.pickups;
  app.settings.seats = config.seats;
  // Every peer builds the same maze sequence from the host's seed.
  startMatch({ seed: config.seed });
  if (app.net) app.net.attachWorld(app.world);
  refreshHud(true);
}

function handleRemoteInput(payload) {
  if (app.net) app.net.applyRemoteInput(payload);
}

function handleSnapshot(snapshot) {
  if (app.net) app.net.applySnapshot(snapshot);
}

/* ---------------------------------------------------------------------- */
/*  Go                                                                    */
/* ---------------------------------------------------------------------- */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

/**
 * Debug handle. Exposed deliberately: it is how the QA harness drives the
 * real game (inject input, read world state) without a build step, and it is
 * handy in the console for anyone tweaking balance.
 */
window.TankArena = app;

export { app };
