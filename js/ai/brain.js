/* =========================================================================
 *  AI brain.
 *
 *  Layers (each cheap, composable):
 *   1. SENSE   — build a threat picture: incoming shells, exposed sightlines,
 *                distance field to each enemy and to the nearest weapon crate.
 *   2. DECIDE  — a small utility scorer picks a stance: HUNT / FLANK / DODGE /
 *                CHASE_ITEM / HOLD.  Stances have hysteresis so the bot does
 *                not vibrate between two behaviours.
 *   3. AIM     — solveShot() for a bank shot on the stance target, blended with
 *                lead prediction and a difficulty-scaled aim error.
 *   4. MOVE    — descend the BFS field towards the chosen waypoint, with a
 *                steering bias away from bullets and a stuck-detector.
 *
 *  Nothing here mutates the world; it only writes tank.input.
 * ========================================================================= */

import { DIFFICULTY, TANK, SHELL, WORLD } from '../core/constants.js';
import { angleDelta, approachAngle, clamp, clamp01, dist, makeRng } from '../core/math.js';
import { buildDistanceField, findPath, smoothPath, thickLineBlocked } from '../core/maze.js';
import { solveShot, threatAt, visibleEnemy, traceShot } from './ballistics.js';

const STANCE = {
  HUNT: 'hunt',
  FLANK: 'flank',
  DODGE: 'dodge',
  ITEM: 'item',
  HOLD: 'hold',
};

export function attachBrain(tank, difficulty = 'normal', seed = 1) {
  tank.bot = {
    difficulty,
    cfg: DIFFICULTY[difficulty] ?? DIFFICULTY.normal,
    rng: makeRng(seed ^ (tank.index + 1) * 2654435761),
    think: 0,
    stance: STANCE.HUNT,
    stanceAge: 0,
    waypoint: null,
    waypointAge: 0,
    aimAngle: 0,
    fireHold: 0,
    stuckTimer: 0,
    lastX: 0,
    lastY: 0,
    stuckFlip: 1,
    targetId: null,
    fieldCache: new Map(),
    navField: null,
    navTargetId: null,
    reactionTimer: 0,
    pendingFire: false,
    desiredAim: null,
    // personality: tiny per-bot jitter so four bots never move in lockstep
    jitter: 0,
    bankBias: 0,
    pressure: 0,
    path: null,
    lockKey: null,
    lockTimer: 0,
    bankAngle: 0,
    bankHold: 0,
    hesitate: 0,
    pathAge: 0,
    pathIndex: 0,
    reverseTimer: 0,
    lastX: tank.x,
    lastY: tank.y,
  };
  tank.bot.jitter = tank.bot.rng.range(0, 6.283);
  tank.bot.bankBias = tank.bot.rng.range(-0.08, 0.08);
  return tank;
}

/** Called once per simulation tick for every AI tank. */
export function updateBrain(world, tank, dt) {
  const bot = tank.bot;
  if (!bot) return;
  const cfg = bot.cfg;

  bot.think -= dt;
  bot.reactionTimer = Math.max(0, bot.reactionTimer - dt);
  bot.stanceAge += dt;

  const enemies = world.tanks.filter((t) => t !== tank && t.alive);

  /* ---- 1. SENSE ------------------------------------------------------ */
  const danger = threatAt(world, tank.x, tank.y, 0.85);
  const seen = visibleEnemy(world.maze, tank, enemies);

  /* ---- 2. DECIDE (only on the think tick to keep it cheap) ------------ */
  if (bot.think <= 0) {
    bot.think = cfg.thinkInterval * (0.75 + bot.rng() * 0.5);
    decide(world, tank, enemies, danger, seen);
  }

  /* ---- 3. AIM -------------------------------------------------------- */
  aim(world, tank, enemies, seen, danger, dt);

  /* ---- 4. MOVE -------------------------------------------------------- */
  move(world, tank, enemies, danger, seen, dt);
}

/* ---------------------------------------------------------------------- */
/*  Decision layer                                                        */
/* ---------------------------------------------------------------------- */
function decide(world, tank, enemies, danger, seen) {
  const bot = tank.bot;
  const cfg = bot.cfg;

  // Dodge overrides almost everything when a shell is about to arrive.
  const lethal = danger.threat > (1.0 - cfg.dodge * 0.55);
  if (lethal && bot.stance !== STANCE.DODGE) {
    setStance(bot, STANCE.DODGE);
    return;
  }
  if (lethal) return;

  // Grab a crate when it is close and the bot is not in a firefight.
  const item = nearestPickup(world, tank);
  if (item) {
    const d = dist(tank.x, tank.y, item.x, item.y);
    const wants = d < 300 && (!seen || d < 170) && bot.rng() < 0.85;
    if (wants && bot.stance !== STANCE.ITEM) {
      setStance(bot, STANCE.ITEM);
      bot.waypoint = { x: item.x, y: item.y };
      bot.waypointAge = 0;
      return;
    }
  }

  if (bot.stance === STANCE.ITEM && !item) setStance(bot, STANCE.HUNT);

  // Pressure: the longer a bot goes without closing on anyone, the more
  // reckless it becomes. Without this two cautious bots can hold opposite
  // corners forever and the round never resolves.
  bot.pressure = Math.min(1, (bot.pressure ?? 0) + cfg.thinkInterval * 0.11);

  if (seen) {
    if (bot.stance !== STANCE.HUNT) setStance(bot, STANCE.HUNT);
    bot.pressure = Math.max(0, bot.pressure - 0.25);
    // Only flank when we have the luxury of time.
    if (bot.pressure < 0.35 && bot.rng() < cfg.aggression * 0.35) {
      bot.waypoint = flankPoint(world, tank, seen.tank);
      bot.waypointAge = 0;
    }
  } else {
    if (bot.stance !== STANCE.FLANK && bot.stance !== STANCE.HUNT) setStance(bot, STANCE.FLANK);
    // Bank-shot opportunism: if a reflection connects right now, take the shot
    // and hold position instead of walking into the open.
    const bankTarget = findBankTarget(world, tank, enemies, cfg);
    if (bankTarget && bot.pressure < 0.6) {
      bot.waypoint = { x: tank.x, y: tank.y };
      bot.targetId = bankTarget.id;
    } else if (!bot.waypoint || bot.pathAge > 1.4 || reached(tank, bot.waypoint, 34)) {
      const target = pickTarget(world, tank, enemies);
      planPath(world, tank, target);
      bot.targetId = target?.id ?? null;
    }
  }
  bot.waypointAge += cfg.thinkInterval;
  bot.pathAge = (bot.pathAge ?? 0) + cfg.thinkInterval;
}

/** Does some reflection direction currently connect with an enemy? */
function findBankTarget(world, tank, enemies, cfg) {
  if (!enemies.length) return null;
  if (tank.bot.rng() > cfg.bankSkill) return null;
  const targets = enemies.map((e) => ({ id: e.id, x: e.x, y: e.y }));
  const solved = solveShot(world.maze, tank, tank.turret, targets, {
    samples: Math.max(24, Math.round(cfg.samples * 0.5)),
    spread: Math.PI * 2,
    bounces: cfg.maxBounces,
  });
  return solved.hit ? { id: solved.hit.tankId, angle: solved.angle } : null;
}

function setStance(bot, stance) {
  if (bot.stance === stance) return;
  bot.stance = stance;
  bot.stanceAge = 0;
}

function reached(tank, wp, tol) {
  return dist(tank.x, tank.y, wp.x, wp.y) < tol;
}

function pickTarget(world, tank, enemies) {
  let best = null;
  let bestScore = -Infinity;
  for (const e of enemies) {
    const d = dist(tank.x, tank.y, e.x, e.y);
    // Closest first; punish the score leader so bots do not farm the same
    // punching bag while the real threat walks around.
    const score = -d + (e.score > tank.score ? -280 : 0) - e.score * 40;
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return best ?? enemies[0] ?? { x: world.maze.spawnPoints[0].x, y: world.maze.spawnPoints[0].y };
}

function nearestPickup(world, tank) {
  let best = null;
  let bestD = Infinity;
  for (const p of world.pickups) {
    const d = dist(tank.x, tank.y, p.x, p.y);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

/** A spot that is beside/behind cover relative to the enemy. */
function flankPoint(world, tank, enemy) {
  const maze = world.maze;
  const enemyDist = dist(tank.x, tank.y, enemy.x, enemy.y);
  // Keep the flank inside a useful engagement radius rather than retreating.
  const away = Math.atan2(tank.y - enemy.y, tank.x - enemy.x) + (enemyDist > 320 ? Math.PI : 0);
  for (const off of [0, 0.7, -0.7, 1.4, -1.4, Math.PI]) {
    const a = away + off;
    for (const r of [140, 220]) {
      const x = clamp(tank.x + Math.cos(a) * r, 40, WORLD.width - 40);
      const y = clamp(tank.y + Math.sin(a) * r, 40, WORLD.height - 40);
      if (thickLineBlocked(maze, tank.x, tank.y, x, y, TANK.radius + 2)) continue;
      if (!thickLineBlocked(maze, enemy.x, enemy.y, x, y, 6)) continue; // want cover from the enemy
      return { x, y };
    }
  }
  return { x: tank.x, y: tank.y };
}

/**
 * Plan an A* route to the target and keep it as a queue of waypoints.
 * Re-planning is throttled: four bots replanning eight times a second would
 * be wasteful, and a path that is 1.4s stale is still perfectly drivable.
 */
function planPath(world, tank, target) {
  const bot = tank.bot;
  const path = findPath(world.maze, tank.x, tank.y, target.x, target.y);
  bot.path = path ? smoothPath(world.maze, path, TANK.radius + 2) : null;
  bot.pathAge = 0;
  if (bot.path && bot.path.length) {
    bot.waypoint = bot.path[0];
    bot.pathIndex = 0;
  } else {
    bot.waypoint = { x: target.x, y: target.y };
    bot.path = null;
  }
}

/** Cache BFS fields (used only for the "which way is the enemy" heuristic). */
function fieldTo(world, tank, target) {
  const bot = tank.bot;
  const key = target?.id ?? 'none';
  if (bot.navTargetId === key && bot.navField) return bot.navField;
  bot.navField = buildDistanceField(world.maze, target.x, target.y);
  bot.navTargetId = key;
  return bot.navField;
}

/* ---------------------------------------------------------------------- */
/*  Aim layer                                                             */
/* ---------------------------------------------------------------------- */
function aim(world, tank, enemies, seen, danger, dt) {
  const bot = tank.bot;
  const cfg = bot.cfg;
  const weapon = tank.weapon;

  let aimAt = null;
  let hasSolution = false;

  if (weapon === 'homing' || weapon === 'rc' || weapon === 'deathray') {
    // These reach their target by themselves; just point at the closest enemy.
    const t = nearestEnemy(tank, enemies);
    if (t) {
      aimAt = Math.atan2(t.y - tank.y, t.x - tank.x);
      hasSolution = true;
    }
  } else if (seen) {
    // Direct fire with lead prediction.
    const lead = predictAim(tank, seen.tank, weapon === 'shotgun' ? 0.9 : 1, cfg.predict);
    aimAt = lead.angle;
    hasSolution = true;
  } else {
    // No line of sight. Looking for a ricochet is the single biggest skill
    // gap: a rookie almost never bothers and therefore only kills what it
    // can see, while an insane bot banks shots around two corners.
    const targets = enemies.map((e) => ({ id: e.id, x: e.x, y: e.y }));
    const willBank = targets.length && bot.rng() < cfg.bankSkill;
    if (willBank) {
      const solved = solveShot(world.maze, tank, tank.turret, targets, {
        samples: cfg.samples,
        spread: Math.PI * 2,
        bounces: cfg.maxBounces,
      });
      if (solved.hit) {
        aimAt = solved.angle + bot.bankBias;
        hasSolution = true;
        bot.bankAngle = aimAt;
        bot.bankHold = 0.8;
      }
    }
    // Keep aiming at the last good bank solution for a moment, otherwise the
    // turret snaps back and forth every think tick.
    if (!hasSolution && bot.bankHold > 0) {
      bot.bankHold -= dt;
      aimAt = bot.bankAngle;
      hasSolution = true;
    }
  }

  if (!hasSolution) {
    // Nothing to shoot at: park the gun over the hull instead of spinning it.
    // A tank scanning the room with its barrel looks broken, and it also
    // telegraphs nothing useful to the player.
    const t = nearestEnemy(tank, enemies);
    aimAt = t ? Math.atan2(t.y - tank.y, t.x - tank.x) : tank.angle;
  }

  // Difficulty-scaled aim error, re-rolled on the think tick.
  if (bot.think <= 0.001 || bot.aimError === undefined) {
    bot.aimError = (bot.rng() - 0.5) * 2 * cfg.aimError;
  }
  const target = aimAt + bot.aimError;

  // Traverse the turret at a finite rate. Weak bots are visibly sluggish and
  // can be out-turned, which is most of what makes them beatable.
  tank.turret = approachAngle(tank.turret, target, cfg.turretRate * dt);
  bot.desiredAim = target;
  tank.input.aim = tank.turret;
  tank.input.aimAbsolute = true;

  /* ---- fire decision -------------------------------------------------- */
  const aligned = Math.abs(angleDelta(tank.turret, target)) < 0.085;
  const canShoot = aligned && tank.fireTimer <= 0 && hasSolution;

  // Reaction time: a target must sit in the crosshair for cfg.reaction
  // seconds before the trigger is pulled.
  const targetKey = seen ? seen.tank.id : 'bank';
  if (targetKey !== bot.lockKey || !aligned) {
    bot.lockKey = targetKey;
    bot.lockTimer = 0;
  }
  bot.lockTimer = (bot.lockTimer ?? 0) + dt;

  // Hesitation: an extra random pause that weak bots suffer every shot.
  if (bot.lockTimer === 0 || bot.hesitate === undefined) {
    bot.hesitate = bot.rng() * cfg.fireHesitation;
  }
  const ready = bot.lockTimer >= cfg.reaction + (bot.hesitate ?? 0);

  if (canShoot && ready && shouldFire(world, tank, enemies, seen, weapon)) {
    tank.input.fire = true;
    bot.hesitate = bot.rng() * cfg.fireHesitation;
    bot.lockTimer = 0;
  } else {
    tank.input.fire = false;
  }
}

function shouldFire(world, tank, enemies, seen, weapon) {
  const bot = tank.bot;
  if (weapon === 'mine') {
    return dist(tank.x, tank.y, ...nearestEnemyPos(tank, enemies)) > 120;
  }
  if (weapon === 'shield') return true;
  if (weapon === 'gatling') return true;
  if (seen) return true;

  // Bank shot: only pull the trigger if the traced path would actually hit.
  const targets = enemies.map((e) => ({ id: e.id, x: e.x, y: e.y }));
  const trace = traceShot(world.maze, tank.x, tank.y, bot.desiredAim ?? tank.turret, {
    bounces: 4,
    maxLength: 2400,
    targets,
    ignoreOwner: tank.id,
  });
  return !!trace.hit;
}

function nearestEnemy(tank, enemies) {
  let best = null;
  let bestD = Infinity;
  for (const e of enemies) {
    const d = dist(tank.x, tank.y, e.x, e.y);
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

function nearestEnemyPos(tank, enemies) {
  const e = nearestEnemy(tank, enemies);
  return e ? [e.x, e.y] : [tank.x, tank.y];
}

/** Aim ahead of a moving target, accounting for shell travel time. */
function predictAim(tank, target, accuracy = 1, leadFactor = 1) {
  const speed = SHELL.speed;
  const d = dist(tank.x, tank.y, target.x, target.y);
  const t = (d / speed) * leadFactor;
  const tx = target.x + target.vx * t * accuracy;
  const ty = target.y + target.vy * t * accuracy;
  return { angle: Math.atan2(ty - tank.y, tx - tank.x), time: t };
}

/* ---------------------------------------------------------------------- */
/*  Movement layer                                                        */
/* ---------------------------------------------------------------------- */
function move(world, tank, enemies, danger, seen, dt) {
  const bot = tank.bot;
  const cfg = bot.cfg;
  const maze = world.maze;

  // RC pilot mode: the tank is parked, so only steering matters.
  if (tank.piloting) {
    tank.input.throttle = 0;
    tank.input.turn = 0;
    return;
  }

  const goal = bot.waypoint ?? { x: tank.x, y: tank.y };

  /* ---- pick a long-range heading ------------------------------------- */
  let dirX = goal.x - tank.x;
  let dirY = goal.y - tank.y;
  let dirLen = Math.hypot(dirX, dirY);
  if (dirLen < 1e-3) {
    // arrived: keep driving so we never sit as a stationary target
    const t = nearestEnemy(tank, enemies);
    if (t) {
      dirX = Math.cos(tank.angle);
      dirY = Math.sin(tank.angle);
    }
    dirLen = 1;
  }
  dirX /= dirLen;
  dirY /= dirLen;

  // Follow the planned route: advance the queue when we reach a node.
  if (bot.path && bot.path.length) {
    while (bot.path.length && reached(tank, bot.path[0], 22)) bot.path.shift();
    if (bot.path.length) {
      const wp = bot.path[0];
      goal.x = wp.x;
      goal.y = wp.y;
      dirX = wp.x - tank.x;
      dirY = wp.y - tank.y;
      dirLen = Math.hypot(dirX, dirY) || 1;
      dirX /= dirLen;
      dirY /= dirLen;
    }
  }

  /* ---- wall avoidance: steer, do not freeze --------------------------- */
  // A single whisker pair is cheap and, unlike the old probe cascade, it
  // never returns "reverse" for a perfectly drivable corridor.
  const heading = Math.atan2(dirY, dirX);
  const safe = avoidWalls(maze, tank, heading);

  /* ---- dodge blend ---------------------------------------------------- */
  let steer = safe;
  if (danger.escape && danger.threat > 0.22) {
    const esc = Math.atan2(danger.escape.y, danger.escape.x);
    const w = clamp01((danger.threat - 0.22) * 2.2) * cfg.dodge;
    steer = blendAngle(safe, esc, w * 0.75);
  }

  const diff = angleDelta(tank.angle, steer);
  tank.input.turn = clamp(diff * 2.6, -1, 1);
  tank.input.throttle = 1;

  // Sharp turns: ease off so we do not grind along a wall.
  if (Math.abs(diff) > 1.5) tank.input.throttle = 0.55;
  if (Math.abs(diff) > 2.4) tank.input.throttle = -0.35;

  /* ---- stuck detector: back out and re-route -------------------------- */
  const moved = dist(tank.x, tank.y, bot.lastX, bot.lastY);
  bot.stuckTimer += dt;
  if (bot.stuckTimer > 0.6) {
    const expected = Math.abs(tank.input.throttle) * Math.hypot(tank.vx, tank.vy) * 0.6;
    if (moved < 3) {
      bot.reverseTimer = 0.45;
      bot.waypoint = null;
      bot.stuckFlip *= -1;
      // nudge the waypoint sideways so we do not retry the same wall
      bot.reRoute = (bot.reRoute ?? 0) + 1;
      bot.aimNoise = bot.rng.range(-1, 1);
    }
    bot.lastX = tank.x;
    bot.lastY = tank.y;
    bot.stuckTimer = 0;
  }
  if (bot.reverseTimer > 0) {
    bot.reverseTimer -= dt;
    tank.input.throttle = -0.85;
    tank.input.turn = clamp(-tank.input.turn, -1, 1);
  }

  /* ---- mine play: back off when the trap is set ----------------------- */
  if (tank.weapon === 'mine' && seen && seen.dist < 110) {
    tank.input.throttle = -0.8;
  }
}

/** Two-whisker wall avoidance: keeps heading unless something is right there. */
function avoidWalls(maze, tank, heading) {
  const probe = 44;
  const check = (a) => {
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    return !thickLineBlocked(maze, tank.x, tank.y, tank.x + dx * probe, tank.y + dy * probe, TANK.radius + 2);
  };
  if (check(heading)) return heading;
  for (const off of [0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.6, -1.6, 2.2, -2.2]) {
    if (check(heading + off)) return heading + off;
  }
  return heading + Math.PI;
}

function blendAngle(a, b, w) {
  const d = angleDelta(a, b);
  return a + d * clamp01(w);
}
