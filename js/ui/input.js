/* =========================================================================
 *  Input — keyboard seats, gamepad, and a dual analogue touch layout.
 *
 *  Seats (classic Tank Trouble style, one keyboard, up to four players):
 *    P1  W A S D  +  F           (left side, most natural for a right hand)
 *    P2  ↑ ← ↓ →  +  M / Enter
 *    P3  Y G H J  +  T           (right-side block)
 *    P4  Numpad 8456 + Numpad 0
 *
 *  Touch: the left half of the screen is a virtual stick for the active seat,
 *  the right half is a stick used as an aim/fire pad.  In two-player touch
 *  mode the screen is split into two halves, each with its own pair of sticks.
 * ========================================================================= */

import { clamp } from '../core/math.js';

export const KEYMAPS = {
  p1: { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD', fire: 'KeyF', alt: ['KeyE', 'Space'] },
  p2: { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', fire: 'KeyM', alt: ['Enter', 'NumpadEnter'] },
  p3: { up: 'KeyY', down: 'KeyH', left: 'KeyG', right: 'KeyJ', fire: 'KeyT', alt: ['KeyU'] },
  p4: { up: 'Numpad8', down: 'Numpad5', left: 'Numpad4', right: 'Numpad6', fire: 'Numpad0', alt: ['NumpadDecimal'] },
};

export const SEAT_KEYS = ['p1', 'p2', 'p3', 'p4'];

/** Virtual stick geometry, in CSS pixels. */
export const STICK = {
  /** ignore jitter this close to where the finger landed */
  dead: 9,
  /** deflection that counts as full tilt */
  radius: 52,
  /** visual base radius */
  base: 58,
  /** a tap inside this radius on the aim stick fires without re-aiming */
  aimDead: 12,
};

export function createInput() {
  return {
    /** seat index steered by the mouse, or -1 */
    mouseSeat: -1,
    keys: new Set(),
    touch: new Map(), // pointerId -> {role, seat, originX, originY, x, y}
    stickX: 0,
    stickY: 0,
    aimX: 0,
    aimY: 0,
    fireHeld: false,
    aimActive: false,
    mouse: { x: 0, y: 0, wx: 0, wy: 0, down: false, right: false, inside: false },
    pads: [],
    lastDevice: 'keyboard',
    onPause: null,
    onRestart: null,
    onMute: null,
    onAny: null,
  };
}

/* ---------------------------------------------------------------------- */
/*  Keyboard                                                              */
/* ---------------------------------------------------------------------- */
export function bindKeyboard(input, target = window) {
  const onDown = (e) => {
    if (e.repeat) {
      input.keys.add(e.code);
      return;
    }
    // don't hijack browser shortcuts
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const typing = e.target instanceof HTMLElement &&
      (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
    if (typing) return;

    input.keys.add(e.code);
    input.lastDevice = 'keyboard';
    if (input.onAny) input.onAny(e.code);

    if (e.code === 'Escape' || e.code === 'KeyP') {
      e.preventDefault();
      input.onPause?.();
    } else if (e.code === 'KeyR' && e.shiftKey) {
      input.onRestart?.();
    } else if (e.code === 'KeyN') {
      input.onMute?.();
    }

    // stop the page from scrolling on arrows/space
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
      e.preventDefault();
    }
  };
  const onUp = (e) => input.keys.delete(e.code);
  const onBlur = () => input.keys.clear();

  target.addEventListener('keydown', onDown, { passive: false });
  target.addEventListener('keyup', onUp);
  window.addEventListener('blur', onBlur);
  return () => {
    target.removeEventListener('keydown', onDown);
    target.removeEventListener('keyup', onUp);
    window.removeEventListener('blur', onBlur);
  };
}

function seatState(input, seatKey) {
  const map = KEYMAPS[seatKey];
  if (!map) return { throttle: 0, turn: 0, fire: false };
  const k = input.keys;
  let throttle = 0;
  let turn = 0;
  if (k.has(map.up)) throttle += 1;
  if (k.has(map.down)) throttle -= 1;
  if (k.has(map.left)) turn -= 1;
  if (k.has(map.right)) turn += 1;
  let fire = k.has(map.fire) || map.alt.some((c) => k.has(c));
  return { throttle, turn, fire };
}

/* ---------------------------------------------------------------------- */
/*  Gamepad                                                               */
/* ---------------------------------------------------------------------- */
function pollPads(input) {
  if (!navigator.getGamepads) return;
  const pads = navigator.getGamepads();
  input.pads = [];
  for (const p of pads) {
    if (!p) continue;
    input.pads.push(p);
  }
}

function padState(pad) {
  if (!pad) return null;
  const ax = pad.axes[0] ?? 0;
  const ay = pad.axes[1] ?? 0;
  const dead = 0.22;
  const turn = Math.abs(ax) > dead ? clamp(ax, -1, 1) : 0;
  const throttle = Math.abs(ay) > dead ? clamp(-ay, -1, 1) : 0;
  const fire = !!(pad.buttons[0]?.pressed || pad.buttons[7]?.pressed);
  return { turn, throttle, fire };
}

/* ---------------------------------------------------------------------- */
/*  Per-frame sampling                                                    */
/* ---------------------------------------------------------------------- */
/**
 * Merged keymap for online play: you are alone at your keyboard, so your seat
 * number must not decide whether you get WASD or the numpad.
 */
export const SOLO_KEYMAP = {
  up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD',
  fire: 'KeyF',
  alt: ['Space', 'KeyE', 'KeyM', 'Enter'],
  extraUp: 'ArrowUp', extraDown: 'ArrowDown', extraLeft: 'ArrowLeft', extraRight: 'ArrowRight',
};

function mergedState(input) {
  const k = input.keys;
  const m = SOLO_KEYMAP;
  let throttle = 0;
  let turn = 0;
  if (k.has(m.up) || k.has(m.extraUp)) throttle += 1;
  if (k.has(m.down) || k.has(m.extraDown)) throttle -= 1;
  if (k.has(m.left) || k.has(m.extraLeft)) turn -= 1;
  if (k.has(m.right) || k.has(m.extraRight)) turn += 1;
  const fire = k.has(m.fire) || m.alt.some((c) => k.has(c));
  return { throttle, turn, fire };
}

export function sampleInputs(input, world, opts = {}) {
  pollPads(input);
  const touchSeats = opts.touchSeats ?? [];
  // >= 0 in online play: exactly one tank is driven from this device.
  const localSeat = opts.localSeat ?? -1;
  const mouseSeat = opts.mouseSeat ?? -1;

  for (const tank of world.tanks) {
    if (tank.isAI) continue;
    if (localSeat >= 0 && tank.index !== localSeat) continue;

    const seatKey = SEAT_KEYS[tank.index];
    let state = localSeat >= 0 ? mergedState(input) : seatState(input, seatKey);

    /* ---- mouse scheme: aim with the cursor, drive with the keys ------- */
    if (mouseSeat === tank.index && input.mouse.inside) {
      const aim = Math.atan2(input.mouse.wy - tank.y, input.mouse.wx - tank.x);
      tank.input.aim = aim;
      tank.input.aimAbsolute = true;
      tank.mouseAimed = true;
      // The hull drives towards the cursor; the turret is already on target.
      const toCursor = Math.hypot(input.mouse.wx - tank.x, input.mouse.wy - tank.y);
      if (input.mouse.right || state.throttle || state.turn) {
        // explicit keys win, so WASD still works alongside the mouse
      } else if (toCursor > 46) {
        state = { throttle: 0, turn: 0, fire: state.fire };
      }
      state.fire = state.fire || input.mouse.down;
    } else {
      tank.mouseAimed = false;
    }

    // gamepad can take over any human seat, in order
    const pad = input.pads[localSeat >= 0 ? 0 : tank.index] ?? null;
    if (pad) {
      const ps = padState(pad);
      if (ps && (ps.throttle || ps.turn || ps.fire)) {
        state = { throttle: ps.throttle, turn: ps.turn, fire: ps.fire };
        input.lastDevice = 'gamepad';
      }
    }

    // touch override (online players always use the first touch cluster)
    const touchIdx = localSeat >= 0 ? 0 : tank.index;
    let touchHeading = null;
    let touchMag = 0;
    if (touchSeats[touchIdx]) {
      const t = touchSeats[touchIdx];
      const active = t.fire || t.aim !== null || t.moveAngle !== null;
      if (active) {
        state = { throttle: 0, turn: 0, fire: t.fire };
        touchHeading = t.moveAngle ?? null;
        touchMag = t.moveMag ?? 0;
        if (t.aim !== null && t.aim !== undefined) {
          tank.input.aim = t.aim;
          tank.input.aimAbsolute = true;
        }
        input.lastDevice = 'touch';
      }
    }

    tank.input.throttle = state.throttle;
    tank.input.turn = state.turn;
    tank.input.fire = state.fire;
    // Absolute heading wins when a stick is deflected; otherwise clear it so a
    // released stick cannot leave the tank driving on a stale direction.
    tank.input.moveAngle = touchHeading;
    tank.input.moveMag = touchMag;

    const touchAiming = touchSeats[touchIdx] && touchSeats[touchIdx].aim !== null;
    if (!touchAiming && !tank.mouseAimed) {
      tank.input.aim = null;
      tank.input.aimAbsolute = false;
    }
  }
}

/* ---------------------------------------------------------------------- */
/*  Touch: dual sticks per active seat                                    */
/* ---------------------------------------------------------------------- */
export function createTouchController(container, opts = {}) {
  const state = {
    active: false,
    seats: [],          // [{throttle, turn, fire, aim}]
    pointers: new Map(),
    seatCount: opts.seatCount ?? 1,
    /** 'auto' | 'single' | 'split' */
    layout: opts.layout ?? 'auto',
  };
  const layer = document.createElement('div');
  layer.className = 'touch-layer';
  layer.innerHTML = '';
  container.appendChild(layer);

  const visuals = [];

  function ensureVisuals() {
    while (visuals.length < state.seatCount) {
      const v = document.createElement('div');
      v.className = 'touch-stick';
      v.innerHTML = `
        <div class="touch-hint move"><span></span></div>
        <div class="touch-hint aim"><span></span></div>
        <div class="touch-live"></div>`;
      layer.appendChild(v);
      visuals.push({
        el: v,
        moveHint: v.querySelector('.touch-hint.move'),
        aimHint: v.querySelector('.touch-hint.aim'),
        live: v.querySelector('.touch-live'),
      });
    }
    for (let i = 0; i < visuals.length; i++) {
      visuals[i].el.style.display = i < state.seatCount ? '' : 'none';
    }
  }

  function seatGeometry(seatIndex) {
    const w = layer.clientWidth;
    const h = layer.clientHeight;
    const per = w / state.seatCount;
    const left = seatIndex * per;
    const stickSize = Math.min(150, Math.max(104, per * 0.34));
    return {
      left,
      width: per,
      moveX: left + stickSize * 0.62,
      moveY: h - stickSize * 0.72,
      aimX: left + per - stickSize * 0.62,
      aimY: h - stickSize * 0.72,
      size: stickSize,
    };
  }

  function reset() {
    for (const s of state.seats) {
      s.throttle = 0;
      s.turn = 0;
      s.fire = false;
      s.aim = null;
      s.moveAngle = null;
      s.moveMag = 0;
      s.movePtr = null;
      s.aimPtr = null;
    }
    state.pointers.clear();
    for (const v of visuals) v.el.classList.remove('on');
  }

  function pointerToSeat(px) {
    const w = layer.clientWidth || 1;
    return clamp(Math.floor((px / w) * state.seatCount), 0, state.seatCount - 1);
  }

  function onDown(e) {
    if (!state.active) return;
    const rect = layer.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const seat = pointerToSeat(px);
    const geo = seatGeometry(seat);
    const st = state.seats[seat];
    if (!st) return;

    const isLeft = px < geo.left + geo.width / 2;
    const role = isLeft ? 'move' : 'aim';
    st[role === 'move' ? 'movePtr' : 'aimPtr'] = e.pointerId;
    state.pointers.set(e.pointerId, { seat, role, ox: px, oy: py, cx: px, cy: py });
    if (role === 'move') {
      st.moveHome = { x: px, y: py };
      // A fresh touch has no direction yet; the tank holds still until the
      // finger actually moves off the origin.
      st.moveAngle = null;
      st.moveMag = 0;
    } else {
      st.aimHome = { x: px, y: py };
      st.fire = true;
      st.aim = null;   // tap without dragging = fire along the current barrel
    }
    if (e.pointerType !== 'mouse') e.preventDefault();
    visualise();
  }

  function onMove(e) {
    const p = state.pointers.get(e.pointerId);
    if (!p) return;
    const rect = layer.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const st = state.seats[p.seat];
    if (!st) return;

    p.cx = px;
    p.cy = py;

    if (p.role === 'move') {
      /*
       * Absolute direction, which is what every mobile twin-stick game does:
       * where the stick points is where the tank goes. The old build mapped
       * the stick onto keyboard throttle/turn, so pushing left meant "rotate
       * counter-clockwise" instead of "drive left" — unusable on a phone.
       */
      const dx = px - p.ox;
      const dy = py - p.oy;
      const mag = Math.hypot(dx, dy);
      if (mag < STICK.dead) {
        st.moveAngle = null;
        st.moveMag = 0;
      } else {
        st.moveAngle = Math.atan2(dy, dx);
        // Full tilt a little before the visual edge so the stick does not
        // feel like it needs to be shoved into the rim.
        st.moveMag = clamp((mag - STICK.dead) / (STICK.radius - STICK.dead), 0, 1);
      }
      st.throttle = 0;
      st.turn = 0;
    } else {
      st.fire = true;
      const dx = px - p.ox;
      const dy = py - p.oy;
      st.aim = Math.hypot(dx, dy) < STICK.aimDead ? null : Math.atan2(dy, dx);
    }
    visualise();
  }

  function onUp(e) {
    const p = state.pointers.get(e.pointerId);
    if (!p) return;
    state.pointers.delete(e.pointerId);
    const st = state.seats[p.seat];
    if (!st) return;
    if (p.role === 'move') {
      st.throttle = 0;
      st.turn = 0;
      st.moveAngle = null;
      st.moveMag = 0;
      st.movePtr = null;
    } else {
      st.fire = false;
      st.aim = null;
      st.aimPtr = null;
    }
    visualise();
  }

  function visualise() {
    for (let i = 0; i < visuals.length; i++) {
      const v = visuals[i];
      const st = state.seats[i];
      const geo = seatGeometry(i);
      v.el.style.left = `${geo.left}px`;
      v.el.style.width = `${geo.width}px`;
      v.el.classList.toggle('on', !!st && (st.movePtr !== null || st.aimPtr !== null));

      // Resting hints: a faint base in each corner so a first-time player can
      // see where the controls are before touching anything.
      v.moveHint.style.left = `${geo.moveX - geo.left}px`;
      v.moveHint.style.top = `${geo.moveY}px`;
      v.aimHint.style.left = `${geo.aimX - geo.left}px`;
      v.aimHint.style.top = `${geo.aimY}px`;
      v.moveHint.classList.toggle('hidden', !!st && st.movePtr !== null);
      v.aimHint.classList.toggle('hidden', !!st && st.aimPtr !== null);
    }

    // Live sticks follow the finger: base pinned where the touch started,
    // knob clamped to the stick radius in the pushed direction.
    for (const v of visuals) {
      v.live.innerHTML = '';
    }
    for (const [, p] of state.pointers) {
      const v = visuals[p.seat];
      if (!v) continue;
      const geo = seatGeometry(p.seat);
      const bx = p.ox - geo.left;
      const by = p.oy;
      const dx = p.cx - p.ox;
      const dy = p.cy - p.oy;
      const mag = Math.min(Math.hypot(dx, dy), STICK.radius);
      const ang = Math.atan2(dy, dx);
      const kx = bx + Math.cos(ang) * mag;
      const ky = by + Math.sin(ang) * mag;

      const base = document.createElement('div');
      base.className = `touch-base ${p.role}`;
      base.style.left = `${bx}px`;
      base.style.top = `${by}px`;
      base.style.width = `${STICK.base * 2}px`;
      base.style.height = `${STICK.base * 2}px`;

      const knob = document.createElement('div');
      knob.className = `touch-knob ${p.role}`;
      knob.style.left = `${kx}px`;
      knob.style.top = `${ky}px`;

      v.live.append(base, knob);
    }
  }

  // Touch/pen only. Many Windows laptops report maxTouchPoints > 0 while the
  // player is using a mouse; if we accepted mouse pointers here the overlay
  // would eat every HUD click and fire the cannon on each left click.
  const touchOnly = (handler) => (e) => {
    if (e.pointerType === 'mouse') return;
    handler(e);
  };

  layer.addEventListener('pointerdown', touchOnly(onDown));
  layer.addEventListener('pointermove', touchOnly(onMove));
  layer.addEventListener('pointerup', touchOnly(onUp));
  layer.addEventListener('pointercancel', touchOnly(onUp));
  layer.addEventListener('pointerleave', touchOnly(onUp));

  const controller = {
    layer,
    state,
    setActive(v) {
      state.active = v;
      // The stylesheet hides .touch-layer by default and shows .touch-layer.on,
      // so toggle the class — clearing an inline style would just fall back
      // to display:none and the sticks would never appear.
      layer.classList.toggle('on', !!v);
      reset();
      if (v) visualise(); // lay the zones out now, not on first touch
    },
    setSeatCount(n) {
      state.seatCount = clamp(n, 1, 4);
      ensureVisuals();
      if (state.active) visualise();
    },
    sample() {
      return state.seats.map((s) => s
        ? {
            throttle: s.throttle || 0,
            turn: s.turn || 0,
            fire: !!s.fire,
            aim: s.aim ?? null,
            moveAngle: s.moveAngle ?? null,
            moveMag: s.moveMag || 0,
          }
        : { throttle: 0, turn: 0, fire: false, aim: null, moveAngle: null, moveMag: 0 });
    },
    reset,
    destroy() {
      layer.remove();
    },
  };

  state.seats = Array.from({ length: 4 }, () => ({
    throttle: 0, turn: 0, fire: false, aim: null,
    moveAngle: null, moveMag: 0, movePtr: null, aimPtr: null,
  }));
  ensureVisuals();
  controller.setActive(false);
  return controller;
}

/**
 * Track the cursor in *world* coordinates. The canvas is letterboxed and
 * scaled, so screen pixels must be mapped back through the view transform.
 */
export function bindMouse(input, canvas, view) {
  const toWorld = (e) => {
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left;
    const sy = e.clientY - r.top;
    input.mouse.x = sx;
    input.mouse.y = sy;
    input.mouse.wx = (sx - view.offsetX) / view.scale;
    input.mouse.wy = (sy - view.offsetY) / view.scale;
    input.mouse.inside = true;
  };

  const onMove = (e) => {
    toWorld(e);
    input.lastDevice = 'mouse';
  };
  const onDown = (e) => {
    toWorld(e);
    if (e.button === 0) input.mouse.down = true;
    if (e.button === 2) input.mouse.right = true;
    input.lastDevice = 'mouse';
  };
  const onUp = (e) => {
    if (e.button === 0) input.mouse.down = false;
    if (e.button === 2) input.mouse.right = false;
  };
  const onLeave = () => {
    input.mouse.inside = false;
    input.mouse.down = false;
    input.mouse.right = false;
  };
  const onCtx = (e) => e.preventDefault();

  canvas.addEventListener('mousemove', onMove);
  canvas.addEventListener('mousedown', onDown);
  window.addEventListener('mouseup', onUp);
  canvas.addEventListener('mouseleave', onLeave);
  canvas.addEventListener('contextmenu', onCtx);

  return () => {
    canvas.removeEventListener('mousemove', onMove);
    canvas.removeEventListener('mousedown', onDown);
    window.removeEventListener('mouseup', onUp);
    canvas.removeEventListener('mouseleave', onLeave);
    canvas.removeEventListener('contextmenu', onCtx);
  };
}

/** True when the device is better served by touch controls. */
/**
 * True only for devices whose *primary* pointer is a finger.
 * `maxTouchPoints > 0` alone is wrong: touch-screen laptops report it while
 * the player is using a mouse, and we would cover the screen with joysticks.
 */
export function prefersTouch() {
  if (window.matchMedia) {
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const noHover = window.matchMedia('(hover: none)').matches;
    return coarse && noHover;
  }
  return 'ontouchstart' in window && navigator.maxTouchPoints > 0;
}
