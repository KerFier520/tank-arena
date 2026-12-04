/* =========================================================================
 *  Small deterministic math kit + seeded RNG.
 *  Everything gameplay-related must be reproducible from a seed so that
 *  remote clients and headless tests replay identical rounds.
 * ========================================================================= */

export const TAU = Math.PI * 2;

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const clamp01 = (v) => clamp(v, 0, 1);
export const lerp = (a, b, t) => a + (b - a) * t;
export const sign = (v) => (v < 0 ? -1 : v > 0 ? 1 : 0);
export const deg = (r) => (r * 180) / Math.PI;
export const rad = (d) => (d * Math.PI) / 180;

/** shortest signed delta between two angles, result in (-PI, PI] */
export function angleDelta(from, to) {
  let d = (to - from) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d <= -Math.PI) d += TAU;
  return d;
}

export function approachAngle(current, target, maxStep) {
  const d = angleDelta(current, target);
  if (Math.abs(d) <= maxStep) return target;
  return current + sign(d) * maxStep;
}

export function approach(current, target, maxStep) {
  const d = target - current;
  if (Math.abs(d) <= maxStep) return target;
  return current + sign(d) * maxStep;
}

export const dist2 = (ax, ay, bx, by) => {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
};
export const dist = (ax, ay, bx, by) => Math.sqrt(dist2(ax, ay, bx, by));

/** Smooth easing used by UI + camera. */
export const easeOutCubic = (t) => 1 - Math.pow(1 - clamp01(t), 3);
export const easeInCubic = (t) => Math.pow(clamp01(t), 3);
export const easeOutBack = (t) => {
  const c = 1.70158;
  const x = clamp01(t) - 1;
  return 1 + (c + 1) * x * x * x + c * x * x;
};

/* ---- RNG (mulberry32) ------------------------------------------------- */
export function makeRng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9;
  const rng = function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.int = (n) => Math.floor(rng() * n);
  rng.range = (lo, hi) => lo + rng() * (hi - lo);
  rng.pick = (arr) => arr[Math.floor(rng() * arr.length)];
  rng.chance = (p) => rng() < p;
  rng.shuffle = (arr) => {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  return rng;
}

export function hashSeed(...parts) {
  let h = 2166136261 >>> 0;
  for (const p of parts) {
    const s = String(p);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 0x9e3779b9;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Round code -> deterministic 32-bit seed. */
export const codeToSeed = (code) => hashSeed('tank-arena', String(code).toUpperCase());

/* ---- Geometry --------------------------------------------------------- */
/** Ray vs axis-aligned box. Returns {t, nx, ny} for the first hit or null. */
export function rayVsRect(px, py, dx, dy, rx, ry, rw, rh) {
  let tmin = -Infinity;
  let tmax = Infinity;
  let nx = 0;
  let ny = 0;

  if (dx !== 0) {
    const inv = 1 / dx;
    let t1 = (rx - px) * inv;
    let t2 = (rx + rw - px) * inv;
    let n1 = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      n1 = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = n1;
      ny = 0;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  } else if (px < rx || px > rx + rw) {
    return null;
  }

  if (dy !== 0) {
    const inv = 1 / dy;
    let t1 = (ry - py) * inv;
    let t2 = (ry + rh - py) * inv;
    let n1 = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      n1 = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = 0;
      ny = n1;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  } else if (py < ry || py > ry + rh) {
    return null;
  }

  if (tmax < 0 || tmin < 0) return null;
  return { t: tmin, nx, ny };
}

/** Segment (a->b, unit dir, len) vs rect; returns hit info or null. */
export function raycastRect(px, py, dx, dy, len, rect) {
  const hit = rayVsRect(px, py, dx, dy, rect.x, rect.y, rect.w, rect.h);
  if (!hit || hit.t > len) return null;
  return hit;
}

/** Circle vs axis-aligned box: returns {t, nx, ny} penetration axis + depth. */
export function circleVsRect(cx, cy, r, rx, ry, rw, rh) {
  const nx = clamp(cx, rx, rx + rw);
  const ny = clamp(cy, ry, ry + rh);
  const dx = cx - nx;
  const dy = cy - ny;
  const d2 = dx * dx + dy * dy;
  if (d2 > r * r) return null;
  if (d2 > 1e-8) {
    const d = Math.sqrt(d2);
    return { nx: dx / d, ny: dy / d, depth: r - d };
  }
  // centre inside the box: push out along the shallowest axis
  const left = cx - rx;
  const right = rx + rw - cx;
  const top = cy - ry;
  const bottom = ry + rh - cy;
  const m = Math.min(left, right, top, bottom);
  if (m === left) return { nx: -1, ny: 0, depth: r + left };
  if (m === right) return { nx: 1, ny: 0, depth: r + right };
  if (m === top) return { nx: 0, ny: -1, depth: r + top };
  return { nx: 0, ny: 1, depth: r + bottom };
}

export function pointInRect(px, py, r) {
  return px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
}

export const roundTo = (v, step) => Math.round(v / step) * step;
