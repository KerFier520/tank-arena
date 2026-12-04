/* =========================================================================
 *  Ballistics — the same integrator the sim uses, but stepped by hand.
 *
 *  The AI's whole "snooker" trick lives here: we march a candidate shot
 *  through the exact grid DDA + mirror-reflection rules of the real shell,
 *  then ask how close it came to each enemy.  The laser sight preview uses
 *  the identical function, so what the player sees is what the shell does.
 * ========================================================================= */

import { TANK, SHELL } from '../core/constants.js';
import { castRay, isWallAtBlock } from '../core/maze.js';

/**
 * Trace one shell path.
 * @returns {{points:number[], hit:null|{x,y,dist,tankId}, minDist:number, bounces:number, length:number}}
 *          points is a flat [x0,y0,x1,y1,...] polyline of the whole path.
 */
export function traceShot(maze, x0, y0, angle, opts = {}) {
  const maxBounces = opts.bounces ?? SHELL.maxBounces;
  const maxLen = opts.maxLength ?? 2600;
  const radius = opts.radius ?? SHELL.radius;
  const targets = opts.targets ?? [];
  const hitRadius = opts.hitRadius ?? TANK.radius;
  const ignoreOwner = opts.ignoreOwner ?? -1;

  let x = x0;
  let y = y0;
  let a = angle;
  let bounces = 0;
  let length = 0;
  let minDist = Infinity;
  const nearest = { id: -1, dist: Infinity, x: 0, y: 0 };
  const points = [x, y];

  for (let seg = 0; seg < 14; seg++) {
    if (length >= maxLen) break;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const budget = Math.max(1, maxLen - length);
    const wall = castRay(maze, x, y, dx, dy, budget + radius * 2);

    // free length along this heading before the shell surface touches a wall
    let segLen = wall.hit ? Math.max(0, wall.dist - radius) : budget;

    // ---- first thing on the way: a tank or the wall? ---------------------
    let firstTank = null;
    let firstTankT = Infinity;
    for (const t of targets) {
      if (!t || t.id === ignoreOwner) continue;
      const tHit = rayCircle(x, y, dx, dy, t.x, t.y, hitRadius + radius);
      if (tHit !== null && tHit <= segLen && tHit < firstTankT) {
        firstTankT = tHit;
        firstTank = t;
      }
    }

    if (firstTank) {
      const hx = x + dx * firstTankT;
      const hy = y + dy * firstTankT;
      points.push(hx, hy);
      if (firstTankT < minDist) minDist = firstTankT;
      return {
        points,
        hit: { x: hx, y: hy, dist: firstTankT, tankId: firstTank.id },
        minDist: Math.max(0, firstTankT - (hitRadius + radius)),
        bounces,
        length: length + firstTankT,
      };
    }

    // ---- measure clean miss distance for this segment -------------------
    if (segLen > 0) {
      for (const t of targets) {
        if (!t || t.id === ignoreOwner) continue;
        const d = pointSegDist(t.x, t.y, x, y, x + dx * segLen, y + dy * segLen);
        const eff = d - hitRadius - radius;
        if (eff < minDist) minDist = eff;
        if (eff < nearest.dist) {
          nearest.id = t.id;
          nearest.dist = eff;
          nearest.x = t.x;
          nearest.y = t.y;
        }
      }
    }

    if (!wall.hit) {
      const nx = x + dx * segLen;
      const ny = y + dy * segLen;
      // If the length budget ran out before any wall, the endpoint is free by
      // construction. Only guard against pathological out-of-bounds values.
      if (!isWallAtBlock(maze, nx, ny)) {
        x = nx;
        y = ny;
        length += segLen;
      }
      points.push(x, y);
      break;
    }

    length += Math.max(0, wall.dist);

    if (bounces >= maxBounces) {
      // Out of bounces: end the polyline just inside the impacted face so it
      // never contains a point buried in a wall (or outside the arena).
      let tx = wall.x + wall.nx * 1.2;
      let ty = wall.y + wall.ny * 1.2;
      for (let n = 0; n < 24 && isWallAtBlock(maze, tx, ty); n++) {
        tx += wall.nx * 1.2;
        ty += wall.ny * 1.2;
      }
      if (isWallAtBlock(maze, tx, ty)) {
        tx = x;
        ty = y;
      }
      points.push(tx, ty);
      break;
    }
    bounces++;

    // Step to the wall face, then find free space again. Corner impacts can
    // need a couple of pixels of separation before the vertex is legal.
    let ox = wall.nx * 0.9;
    let oy = wall.ny * 0.9;
    let px = wall.x + ox;
    let py = wall.y + oy;
    for (let n = 0; n < 6 && isWallAtBlock(maze, px, py); n++) {
      ox += wall.nx * 0.9;
      oy += wall.ny * 0.9;
      px = wall.x + ox;
      py = wall.y + oy;
    }
    if (isWallAtBlock(maze, px, py)) break;
    x = px;
    y = py;
    points.push(x, y);

    const dot = dx * wall.nx + dy * wall.ny;
    const rx = dx - 2 * dot * wall.nx;
    const ry = dy - 2 * dot * wall.ny;
    if (Math.hypot(rx, ry) < 1e-6) break;
    a = Math.atan2(ry, rx);
  }

  return {
    points,
    hit: null,
    minDist: Math.max(0, minDist),
    bounces,
    length,
  };
}

/** Ray-vs-circle: distance along the ray to first intersection, or null. */
export function rayCircle(px, py, dx, dy, cx, cy, r) {
  const ox = px - cx;
  const oy = py - cy;
  const b = ox * dx + oy * dy;
  const c = ox * ox + oy * oy - r * r;
  if (c > 0 && b > 0) return null; // starting outside and pointing away
  const disc = b * b - c;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  const t1 = -b - sq;
  if (t1 >= 0) return t1;
  const t2 = -b + sq;
  return t2 >= 0 ? 0 : null;
}

function pointSegDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 > 1e-9 ? (wx * vx + wy * vy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + vx * t;
  const cy = ay + vy * t;
  return Math.hypot(px - cx, py - cy);
}

/**
 * Coarse-to-fine angle search for the best shot on any target.
 * Returns {angle, score, hit, bounces}. Lower score is better; a real hit
 * scores around -1000 so it always beats a miss.
 */
export function solveShot(maze, shooter, angleHint, targets, opts = {}) {
  const samples = Math.max(8, opts.samples ?? 72);
  const spread = opts.spread ?? Math.PI * 2;
  const maxBounces = opts.bounces ?? SHELL.maxBounces;
  const maxLength = opts.maxLength ?? 2400;
  const preferBounces = opts.preferBounces ?? 6;
  let best = { angle: angleHint, score: Infinity, hit: null, bounces: 0 };

  const evalAngle = (a) => {
    const res = traceShot(maze, shooter.x, shooter.y, a, {
      bounces: maxBounces,
      maxLength,
      targets,
      ignoreOwner: shooter.id,
    });
    const score = res.hit
      ? -1000 + res.length * 0.02 + res.bounces * preferBounces
      : res.minDist + res.length * 0.004;
    return { score, res };
  };

  for (let i = 0; i < samples; i++) {
    const a = angleHint + (i / samples) * spread - spread / 2;
    const { score, res } = evalAngle(a);
    if (score < best.score) best = { angle: a, score, hit: res.hit, bounces: res.bounces };
  }

  // refine around the winner with three halving passes
  let refineStep = spread / samples;
  for (let pass = 0; pass < 3; pass++) {
    refineStep *= 0.3;
    for (let k = -2; k <= 2; k++) {
      const a = best.angle + k * refineStep;
      const { score, res } = evalAngle(a);
      if (score < best.score) best = { angle: a, score, hit: res.hit, bounces: res.bounces };
    }
  }
  return best;
}

/** Which enemy can I currently see? Returns {tank, dist} or null. */
export function visibleEnemy(maze, tank, enemies) {
  let best = null;
  for (const e of enemies) {
    if (!e.alive) continue;
    const ang = Math.atan2(e.y - tank.y, e.x - tank.x);
    const res = traceShot(maze, tank.x, tank.y, ang, {
      bounces: 0,
      maxLength: 2000,
      targets: [e],
      ignoreOwner: tank.id,
    });
    if (res.hit && res.hit.tankId === e.id) {
      const d = Math.hypot(e.x - tank.x, e.y - tank.y);
      if (!best || d < best.dist) best = { tank: e, dist: d, angle: ang };
    }
  }
  return best;
}

/**
 * Danger sampling for a position: how many shells are converging on it and
 * how soon. Returns a 0..1 threat level plus the best escape direction.
 */
export function threatAt(world, x, y, horizon = 0.7) {
  let threat = 0;
  let bestEscape = null;
  let worst = -1;
  const selfRad = TANK.radius + 5;
  for (const shell of world.shells) {
    const relX = x - shell.x;
    const relY = y - shell.y;
    const vx = Math.cos(shell.angle) * shell.speed;
    const vy = Math.sin(shell.angle) * shell.speed;
    const rel2 = relX * relX + relY * relY;
    if (rel2 > 640 * 640) continue;
    const v2 = vx * vx + vy * vy;
    // relative position of the target wrt the shell shrinks at -v, so the
    // closest approach happens at t = (rel . v) / |v|^2
    let t = v2 > 1e-6 ? (relX * vx + relY * vy) / v2 : -1;
    t = Math.max(0, Math.min(horizon, t));
    const cx = relX - vx * t;
    const cy = relY - vy * t;
    const d = Math.hypot(cx, cy);
    if (d < selfRad + 8) {
      const urgency = Math.pow(1 - t / horizon, 2) * 1.5;
      threat += urgency;
      const side = relX * -vy + relY * vx >= 0 ? 1 : -1;
      const l = Math.hypot(vx, vy) || 1;
      if (urgency > worst) {
        worst = urgency;
        bestEscape = { x: (-vy / l) * side, y: (vx / l) * side, urgency };
      }
    }
  }
  return { threat: Math.min(1, threat), escape: bestEscape };
}

/**
 * Value of being at (x,y): lower is better. Combines distance to goal,
 * exposure to enemy fire lines and bullet threats.
 */
export function positionScore(world, x, y, goal, enemies, opts = {}) {
  let score = Math.hypot(goal.x - x, goal.y - y) * (opts.goalWeight ?? 1);
  const threat = threatAt(world, x, y, opts.horizon ?? 0.65);
  score += threat.threat * (opts.threatWeight ?? 900);

  let exposure = 0;
  for (const e of enemies) {
    if (!e.alive) continue;
    const ang = Math.atan2(y - e.y, x - e.x);
    const trace = traceShot(world.maze, e.x, e.y, ang, {
      bounces: 0, maxLength: 1900, targets: [{ id: -999, x, y }], hitRadius: 4,
    });
    if (trace.hit) exposure += 1 / (1 + Math.hypot(e.x - x, e.y - y) / 280);
  }
  score += exposure * (opts.exposureWeight ?? 280);
  return { score, threat };
}
