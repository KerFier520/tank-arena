/* =========================================================================
 *  Simulation core — tanks, shells, pickups, round flow.
 *
 *  Design notes
 *  ------------
 *  * Fixed 120Hz step, no interpolation inside the sim so replays and remote
 *    clients can reproduce a round from (seed, inputs[]).
 *  * A shell is a point that reflects off grid walls with an exact mirror
 *    bounce; we sub-step it so it can never tunnel through a 40px wall.
 *  * Everything is plain data: no classes with hidden state, easy to snapshot.
 * ========================================================================= */

import {
  WORLD, TANK, SHELL, GATLING, HOMING, RC, FRAG, MINE, DEATHRAY,
  PICKUP, MATCH, WEAPONS, DROP_TABLE, PLAYER_COLORS, THEMES,
} from './constants.js';
import {
  TAU, clamp, angleDelta, approachAngle, approach, dist, makeRng, dist2,
} from './math.js';
import { createMaze, castRay, resolveCircle } from './maze.js';

export const EVT = {
  FIRE: 'fire',
  BOUNCE: 'bounce',
  EXPLODE: 'explode',
  HIT: 'hit',
  DEATH: 'death',
  SHOTGUN: 'shotgun',
  PICKUP: 'pickup',
  RAY: 'ray',
  MINE: 'mine',
  MINE_ARMED: 'mineArmed',
  BOOM: 'boom',
  SPAWN: 'spawn',
  ROUND_END: 'roundEnd',
};

let nextEntityId = 1;
const newId = () => nextEntityId++;

/* ---------------------------------------------------------------------- */
/*  Tank factory                                                          */
/* ---------------------------------------------------------------------- */
export function createTank(index, opts = {}) {
  const color = PLAYER_COLORS[index % PLAYER_COLORS.length];
  return {
    id: newId(),
    index,
    name: opts.name ?? `P${index + 1}`,
    isAI: !!opts.isAI,
    difficulty: opts.difficulty ?? 'normal',
    color,
    x: 0,
    y: 0,
    angle: 0,
    turret: 0,
    vx: 0,
    vy: 0,
    alive: true,
    respawnTimer: 0,
    score: 0,
    kills: 0,
    deaths: 0,
    weapon: 'cannon',
    ammo: Infinity,
    fireTimer: 0,
    shield: 0,
    invuln: 0,
    recoil: 0,
    treadPhase: 0,
    lastAttacker: null,
    /** transient input, replaced each tick by the controller */
    input: {
      throttle: 0, turn: 0, fire: false, aim: null, aimAbsolute: false, reverse: false,
      /** absolute desired heading in radians, or null for rotate-and-advance */
      moveAngle: null,
      /** 0..1 stick deflection; only meaningful with moveAngle */
      moveMag: 0,
    },
    /** set while piloting an RC missile */
    piloting: null,
    bot: null,
    dmgFlash: 0,
    spawnGlow: 0,
  };
}

/* ---------------------------------------------------------------------- */
/*  World factory                                                         */
/* ---------------------------------------------------------------------- */
export function createWorld(config = {}) {
  const seed = config.seed ?? (Math.random() * 0xffffffff) >>> 0;
  const players = clamp(config.players ?? 2, 2, 4);
  const world = {
    seed,
    rng: makeRng(seed),
    round: 0,
    maze: null,
    roundSeed: 0,
    theme: THEMES[0],
    tanks: [],
    shells: [],
    mines: [],
    pickups: [],
    beams: [],
    particles: [],
    pickupsEnabled: config.pickupsEnabled !== false,
    // Infinity (or 0 from the UI) means endless: rounds keep cycling.
    targetScore: config.targetScore === 0 ? Infinity : (config.targetScore ?? MATCH.targetScore),
    players,
    state: 'countdown', // countdown | playing | roundOver | matchOver
    stateTimer: MATCH.countdown,
    countdown: MATCH.countdown,
    events: [],
    time: 0,
    roundTime: 0,
    lastPickupAt: 0,
    winner: null,
    config,
    /** slow-motion grace after a kill, purely cosmetic */
    hitstop: 0,
    shake: 0,
    killFeed: [],
  };

  for (let i = 0; i < players; i++) {
    const spec = config.playerSpecs?.[i] ?? {};
    const tank = createTank(i, {
      name: spec.name ?? `P${i + 1}`,
      isAI: spec.type === 'ai',
      difficulty: spec.difficulty ?? 'normal',
    });
    world.tanks.push(tank);
  }

  startRound(world, 0);
  return world;
}

/* ---------------------------------------------------------------------- */
/*  Round setup                                                           */
/* ---------------------------------------------------------------------- */
export function startRound(world, roundIndex) {
  world.round = roundIndex;
  world.roundSeed = (world.seed + roundIndex * 7919) >>> 0;
  const rng = makeRng(world.roundSeed);
  const theme = THEMES[Math.floor(rng() * THEMES.length)];
  world.theme = theme;
  world.maze = createMaze(world.roundSeed, { theme: theme.id });

  world.shells.length = 0;
  world.mines.length = 0;
  world.pickups.length = 0;
  world.beams.length = 0;
  world.particles.length = 0;
  world.events.length = 0;
  world.roundTime = 0;
  world.lastPickupAt = 0;
  world.winner = null;
  world.state = 'countdown';
  world.stateTimer = MATCH.countdown;
  world.countdown = MATCH.countdown;

  const spawns = rng.shuffle(world.maze.spawnPoints);
  world.tanks.forEach((tank, i) => {
    const s = spawns[i % spawns.length];
    respawnTank(tank, s, i);
  });
}

export function respawnTank(tank, spawn, i = tank.index) {
  tank.x = spawn.x;
  tank.y = spawn.y;
  tank.angle = spawn.facing ?? 0;
  tank.turret = tank.angle;
  tank.vx = 0;
  tank.vy = 0;
  tank.alive = true;
  tank.respawnTimer = 0;
  tank.weapon = 'cannon';
  tank.ammo = Infinity;
  tank.fireTimer = 0;
  tank.shield = 0;
  tank.invuln = TANK.invulnAfterSpawn;
  tank.recoil = 0;
  tank.piloting = null;
  tank.spawnGlow = 1;
  tank.dmgFlash = 0;
  tank.spawnIndex = i;
}

/* ---------------------------------------------------------------------- */
/*  Main step                                                             */
/* ---------------------------------------------------------------------- */
export function stepWorld(world, dtRaw) {
  const dt = Math.min(dtRaw, WORLD.maxFrameDt);
  world.time += dt;
  if (world.hitstop > 0) world.hitstop = Math.max(0, world.hitstop - dt);
  if (world.shake > 0) world.shake = Math.max(0, world.shake - dt * 26);

  // consume events once per frame for the presenter
  if (world.state === 'countdown') {
    world.stateTimer -= dt;
    world.countdown = Math.max(0, world.stateTimer);
    stepParticles(world, dt);
    if (world.stateTimer <= 0) {
      world.state = 'playing';
      world.roundTime = 0;
      for (const t of world.tanks) t.invuln = Math.max(t.invuln, 0.35);
    }
    return;
  }

  if (world.state === 'roundOver') {
    world.stateTimer -= dt;
    stepParticles(world, dt);
    stepShells(world, dt, true);
    if (world.stateTimer <= 0) {
      if (world.winner && world.tanks.some((t) => t.score >= world.targetScore)) {
        world.state = 'matchOver';
        world.winner = world.tanks.reduce((a, b) => (b.score > a.score ? b : a));
      } else {
        startRound(world, world.round + 1);
      }
    }
    return;
  }

  if (world.state === 'matchOver') {
    stepParticles(world, dt);
    return;
  }

  /* ---- playing -------------------------------------------------------- */
  world.roundTime += dt;
  const simDt = dt * (world.hitstop > 0 ? 0.28 : 1);

  for (const tank of world.tanks) {
    if (!tank.alive) continue;
    stepTank(world, tank, simDt);
  }
  stepShells(world, simDt, false);
  stepMines(world, simDt);
  stepBeams(world, simDt);
  stepPickups(world, simDt);
  stepParticles(world, simDt);

  if (world.pickupsEnabled) {
    const since = world.roundTime - world.lastPickupAt;
    const first = world.pickups.length === 0 && world.roundTime > PICKUP.firstSpawn;
    if ((first || since > PICKUP.interval) && world.pickups.length < PICKUP.maxOnField) {
      spawnPickup(world);
      world.lastPickupAt = world.roundTime;
    }
  }

  checkRoundEnd(world);
}

/* ---------------------------------------------------------------------- */
/*  Tank movement + firing                                                */
/* ---------------------------------------------------------------------- */
function stepTank(world, tank, dt) {
  tank.fireTimer = Math.max(0, tank.fireTimer - dt);
  tank.invuln = Math.max(0, tank.invuln - dt);
  tank.recoil = approach(tank.recoil, 0, dt * 120);
  tank.dmgFlash = Math.max(0, tank.dmgFlash - dt * 3);
  tank.spawnGlow = Math.max(0, tank.spawnGlow - dt * 1.6);

  const input = tank.input || {};

  /* ---- RC missile piloting: the tank is frozen, the missile steers ----- */
  if (tank.weapon === 'rc' && tank.ammo === 0) {
    tank.weapon = 'cannon';
    tank.ammo = Infinity;
  }

  let throttle = clamp(input.throttle || 0, -1, 1);
  const turn = clamp(input.turn || 0, -1, 1);

  if (input.moveAngle !== null && input.moveAngle !== undefined) {
    /*
     * Absolute-heading mode (touch sticks, and anything else that gives a
     * direction rather than a rotate-and-advance pair).
     *
     * The stick points somewhere, so the tank turns to face that heading and
     * drives, instead of being rotated a tick at a time. Two details decide
     * whether this feels right:
     *  - If the heading is far behind us, reverse rather than perform a slow
     *    180: in a one-tank-wide corridor, spinning is a death sentence.
     *  - While still swinging onto the heading, keep a little throttle so the
     *    tank never feels stuck, but not full, or it slides wide of corners.
     */
    const mag = clamp(input.moveMag ?? 1, 0, 1);
    if (mag > 0.001) {
      const want = input.moveAngle;
      const err = angleDelta(tank.angle, want);
      const reverse = Math.abs(err) > TANK.reverseThreshold;
      const target = reverse ? want + Math.PI : want;
      const steerErr = angleDelta(tank.angle, target);
      const rate = TANK.turnRate * TANK.touchTurnBoost * dt;
      tank.angle = approachAngle(tank.angle, target, rate);
      tank.angle = ((tank.angle % TAU) + TAU) % TAU;

      const align = Math.max(TANK.turnCreep, Math.cos(steerErr));
      throttle = (reverse ? -1 : 1) * mag * align;
    } else {
      throttle = 0;
    }
  } else if (turn) {
    tank.angle += turn * TANK.turnRate * dt;
    tank.angle = ((tank.angle % TAU) + TAU) % TAU;
  }

  const maxSpeed = throttle >= 0 ? TANK.speed : TANK.reverseSpeed;
  const targetSpeed = throttle * maxSpeed;
  const curSpeed = tank.vx * Math.cos(tank.angle) + tank.vy * Math.sin(tank.angle);
  const newSpeed = approach(curSpeed, targetSpeed, TANK.accel * dt);
  const lateral = tank.vx * -Math.sin(tank.angle) + tank.vy * Math.cos(tank.angle);
  const dampedLateral = lateral * Math.max(0, 1 - TANK.friction * dt);

  tank.vx = Math.cos(tank.angle) * newSpeed + -Math.sin(tank.angle) * dampedLateral;
  tank.vy = Math.sin(tank.angle) * newSpeed + Math.cos(tank.angle) * dampedLateral;

  const speed = Math.hypot(tank.vx, tank.vy);
  tank.x += tank.vx * dt;
  tank.y += tank.vy * dt;
  tank.treadPhase += speed * dt * 0.09;

  clampTankToWalls(world, tank);
  pushTanksApart(world, tank);

  /* ---- turret --------------------------------------------------------- */
  if (input.aim !== null && input.aim !== undefined) {
    if (input.aimAbsolute) {
      // Normalise: an unwrapped absolute aim would make the HUD, laser sight
      // and network snapshots drift into meaningless values over a round.
      tank.turret = ((input.aim % TAU) + TAU) % TAU;
    } else {
      tank.turret = approachAngle(tank.turret, input.aim, TANK.turnRate * 2.2 * dt);
    }
  } else {
    tank.turret = approachAngle(tank.turret, tank.angle, TANK.turnRate * 1.6 * dt);
  }

  /* ---- firing --------------------------------------------------------- */
  if (input.fire) tryFire(world, tank);
}

function clampTankToWalls(world, tank) {
  const res = resolveCircle(world.maze, tank.x, tank.y, TANK.radius);
  if (!res) return;
  tank.x = res.x;
  tank.y = res.y;
  // kill the velocity component going into the wall
  const vn = tank.vx * res.nx + tank.vy * res.ny;
  if (vn < 0) {
    tank.vx -= res.nx * vn;
    tank.vy -= res.ny * vn;
  }
}

function pushTanksApart(world, self) {
  for (const other of world.tanks) {
    if (other === self || !other.alive) continue;
    const dx = self.x - other.x;
    const dy = self.y - other.y;
    const d2 = dx * dx + dy * dy;
    const minD = TANK.radius * 2;
    if (d2 > minD * minD || d2 < 1e-6) continue;
    const d = Math.sqrt(d2);
    const push = (minD - d) * 0.5;
    const nx = dx / d;
    const ny = dy / d;
    self.x += nx * push;
    self.y += ny * push;
    other.x -= nx * push;
    other.y -= ny * push;
    clampTankToWalls(world, self);
    clampTankToWalls(world, other);
  }
}

export function muzzleTip(tank) {
  const a = tank.turret;
  return {
    x: tank.x + Math.cos(a) * TANK.muzzleOffset,
    y: tank.y + Math.sin(a) * TANK.muzzleOffset,
    angle: a,
  };
}

function tryFire(world, tank) {
  if (tank.fireTimer > 0) return;
  if (tank.weapon === 'rc' && tank.ammo <= 0) {
    tank.weapon = 'cannon';
    tank.ammo = Infinity;
  }
  const weapon = WEAPONS[tank.weapon] ?? WEAPONS.cannon;

  if (tank.weapon === 'cannon') {
    if (countShells(world, tank) >= TANK.maxBullets) return;
  }
  if (tank.ammo <= 0) {
    tank.weapon = 'cannon';
    tank.ammo = Infinity;
    tank.fireTimer = TANK.fireCooldown;
    return;
  }

  const tip = muzzleTip(tank);
  tank.fireTimer = TANK.fireCooldown;
  tank.recoil = 1;

  switch (tank.weapon) {
    case 'gatling': {
      tank.fireTimer = GATLING.interval;
      spawnShell(world, tank, {
        x: tip.x, y: tip.y,
        angle: tip.angle + (world.rng() - 0.5) * GATLING.spread,
        speed: GATLING.speed,
        radius: GATLING.radius,
        bounces: GATLING.bounces,
        life: GATLING.life,
        kind: 'gatling',
      });
      world.shake = Math.max(world.shake, 1.2);
      break;
    }
    case 'shotgun': {
      for (let i = -1; i <= 1; i++) {
        spawnShell(world, tank, {
          x: tip.x, y: tip.y,
          angle: tip.angle + i * 0.14,
          speed: SHELL.speed * 0.86,
          radius: 3.6,
          bounces: 2,
          life: 3.4,
          kind: 'shotgun',
        });
      }
      world.shake = Math.max(world.shake, 3.5);
      world.events.push({ type: EVT.SHOTGUN, x: tip.x, y: tip.y, a: tip.angle, color: tank.color.body });
      break;
    }
    case 'laser': {
      spawnShell(world, tank, {
        x: tip.x, y: tip.y, angle: tip.angle,
        speed: SHELL.speed * 1.85, radius: 3.4, bounces: 5, life: 4.2, kind: 'laser',
      });
      world.shake = Math.max(world.shake, 2);
      break;
    }
    case 'deathray': {
      fireDeathRay(world, tank);
      break;
    }
    case 'frag': {
      spawnShell(world, tank, {
        x: tip.x, y: tip.y, angle: tip.angle,
        speed: 420, radius: 6.2, bounces: 2, life: 4.5, kind: 'frag',
      });
      break;
    }
    case 'homing': {
      spawnShell(world, tank, {
        x: tip.x, y: tip.y, angle: tip.angle,
        speed: HOMING.speed, radius: HOMING.radius, bounces: 0,
        life: HOMING.life, kind: 'homing', homing: true,
      });
      break;
    }
    case 'rc': {
      const shell = spawnShell(world, tank, {
        x: tip.x, y: tip.y, angle: tip.angle,
        speed: RC.speed, radius: RC.radius, bounces: 0,
        life: RC.life, kind: 'rc', piloted: true,
      });
      tank.piloting = shell.id;
      break;
    }
    case 'mine': {
      placeMine(world, tank);
      break;
    }
    case 'shield': {
      tank.shield = Math.min(2, tank.shield + 1);
      tank.ammo -= 1;
      if (tank.ammo <= 0) {
        tank.weapon = 'cannon';
        tank.ammo = Infinity;
      }
      world.events.push({ type: EVT.PICKUP, x: tank.x, y: tank.y, color: weapon.color, label: '护盾' });
      return;
    }
    default: {
      spawnShell(world, tank, {
        x: tip.x, y: tip.y, angle: tip.angle,
        speed: SHELL.speed, radius: SHELL.radius, bounces: SHELL.maxBounces,
        life: SHELL.life, kind: 'cannon',
      });
      break;
    }
  }

  if (tank.weapon !== 'cannon' && tank.weapon !== 'mine') {
    tank.ammo -= 1;
    if (tank.ammo <= 0) {
      tank.weapon = 'cannon';
      tank.ammo = Infinity;
    }
  } else if (tank.weapon === 'mine') {
    tank.ammo -= 1;
    if (tank.ammo <= 0) {
      tank.weapon = 'cannon';
      tank.ammo = Infinity;
    }
  }

  world.events.push({ type: EVT.FIRE, x: tip.x, y: tip.y, a: tip.angle, color: tank.color.body, kind: tank.weapon });
  if (tank.weapon !== 'gatling') world.shake = Math.max(world.shake, tank.weapon === 'cannon' ? 3 : 4.5);
}

function countShells(world, tank) {
  let n = 0;
  for (const s of world.shells) if (s.owner === tank.id && s.kind === 'cannon') n++;
  return n;
}

function spawnShell(world, tank, cfg) {
  const shell = {
    id: newId(),
    owner: tank.id,
    ownerIndex: tank.index,
    color: tank.color.body,
    x: cfg.x,
    y: cfg.y,
    angle: cfg.angle,
    speed: cfg.speed,
    radius: cfg.radius,
    bounces: cfg.bounces,
    bouncesLeft: cfg.bounces,
    life: cfg.life,
    age: 0,
    kind: cfg.kind,
    homing: !!cfg.homing,
    piloted: !!cfg.piloted,
    target: null,
    dead: false,
    trail: [],
    hitShield: false,
  };
  world.shells.push(shell);
  return shell;
}

function placeMine(world, tank) {
  const count = world.mines.filter((m) => m.owner === tank.id).length;
  if (count >= MINE.maxPerPlayer) {
    // recycle the oldest so the ability never feels dead
    const oldest = world.mines.filter((m) => m.owner === tank.id).sort((a, b) => a.age - b.age)[0];
    if (oldest) oldest.dead = true;
  }
  const bx = tank.x - Math.cos(tank.angle) * 26;
  const by = tank.y - Math.sin(tank.angle) * 26;
  world.mines.push({
    id: newId(),
    owner: tank.id,
    ownerIndex: tank.index,
    x: bx,
    y: by,
    age: 0,
    arm: MINE.armDelay,
    dead: false,
    color: tank.color.body,
  });
  world.events.push({ type: EVT.MINE, x: bx, y: by, color: tank.color.body });
}

function fireDeathRay(world, tank) {
  const a = tank.turret;
  world.beams.push({
    id: newId(),
    owner: tank.id,
    x: tank.x,
    y: tank.y,
    angle: a,
    t: 0,
    duration: DEATHRAY.duration,
    width: DEATHRAY.width,
    color: '#c86bff',
    hitSet: new Set(),
  });
  world.shake = Math.max(world.shake, 12);
  world.events.push({ type: EVT.RAY, x: tank.x, y: tank.y, a, color: '#c86bff' });
}

/* ---------------------------------------------------------------------- */
/*  Shell simulation                                                      */
/* ---------------------------------------------------------------------- */
function stepShells(world, dt, frozen) {
  const alive = [];
  const maze = world.maze;
  for (const shell of world.shells) {
    if (shell.dead) continue;
    shell.age += dt;
    if (shell.age > shell.life) {
      if (shell.kind === 'frag') explodeFrag(world, shell);
      continue;
    }

    if (shell.piloted) {
      const owner = world.tanks.find((t) => t.id === shell.owner);
      const input = owner?.input ?? {};
      if (input.turn) shell.angle += input.turn * RC.turn * dt * 1.2;
      if (owner) {
        owner.x = clamp(owner.x, 0, WORLD.width);
      }
      const ownerAlive = owner && owner.alive;
      if (!ownerAlive) {
        shell.dead = true;
        continue;
      }
      // tank is frozen while piloting
      owner.vx *= 0.85;
      owner.vy *= 0.85;
      owner.turret = shell.angle;
      if (input.fire2) {
        // detonate on demand
        boom(world, shell.x, shell.y, FRAG.blastR * 0.7, shell.ownerIndex);
        shell.dead = true;
        continue;
      }
    }

    if (shell.homing && !shell.piloted) {
      const target = pickHomingTarget(world, shell);
      if (target) {
        const desired = Math.atan2(target.y - shell.y, target.x - shell.x);
        shell.angle = approachAngle(shell.angle, desired, HOMING.turn * dt);
      }
    }

    // integrate with sub-steps so we never tunnel
    let remaining = shell.speed * dt;
    let guard = 0;
    while (remaining > 0 && !shell.dead && guard++ < 12) {
      const stepLen = Math.min(remaining, 6);
      remaining -= stepLen;
      const dx = Math.cos(shell.angle);
      const dy = Math.sin(shell.angle);
      const hit = castRay(maze, shell.x, shell.y, dx, dy, stepLen + shell.radius);

      if (hit.hit && hit.dist <= stepLen + shell.radius) {
        // move to just before the wall
        const travel = Math.max(0, hit.dist - shell.radius - 0.05);
        shell.x += dx * travel;
        shell.y += dy * travel;

        if (shell.kind === 'frag') {
          explodeFrag(world, shell);
          shell.dead = true;
          break;
        }
        if (shell.kind === 'homing' || shell.kind === 'rc') {
          boom(world, shell.x, shell.y, 46, shell.ownerIndex);
          shell.dead = true;
          break;
        }
        if (shell.bouncesLeft <= 0) {
          shell.dead = true;
          world.events.push({ type: EVT.BOUNCE, x: shell.x, y: shell.y, nx: hit.nx, ny: hit.ny, color: shell.color });
          break;
        }
        shell.bouncesLeft--;
        const dot = dx * hit.nx + dy * hit.ny;
        const rx = dx - 2 * dot * hit.nx;
        const ry = dy - 2 * dot * hit.ny;
        shell.angle = Math.atan2(ry, rx);
        shell.x += hit.nx * 0.6;
        shell.y += hit.ny * 0.6;
        shell.speed *= 0.985;
        if (shell.speed < SHELL.speed * SHELL.minSpeed) {
          shell.dead = true;
          break;
        }
        world.events.push({ type: EVT.BOUNCE, x: shell.x, y: shell.y, nx: hit.nx, ny: hit.ny, color: shell.color });
      } else {
        shell.x += dx * stepLen;
        shell.y += dy * stepLen;
      }

      // tank collisions
      for (const tank of world.tanks) {
        if (!tank.alive) continue;
        if (tank.id === shell.owner && shell.age < 0.18) continue; // don't shoot yourself at the muzzle
        if (shell.hitSet?.has(tank.id)) continue;
        const rr = TANK.radius + shell.radius;
        if (dist2(shell.x, shell.y, tank.x, tank.y) <= rr * rr) {
          applyHit(world, tank, shell);
          if (shell.kind === 'frag') explodeFrag(world, shell);
          shell.dead = true;
          break;
        }
      }
      if (shell.dead) break;
    }

    if (!shell.dead) {
      shell.trail.push(shell.x, shell.y);
      if (shell.trail.length > 16) shell.trail.splice(0, 2);
      alive.push(shell);
    }
  }

  world.shells = frozen ? [] : alive;
  if (!frozen) {
    // keep the "who is piloting what" flags in sync
    for (const shell of world.shells) {
      if (!shell.piloted) continue;
      const owner = world.tanks.find((t) => t.id === shell.owner);
      if (owner) owner.piloting = shell.id;
    }
  }
  for (const tank of world.tanks) {
    if (tank.piloting && !world.shells.some((s) => s.id === tank.piloting)) tank.piloting = null;
  }
}

function pickHomingTarget(world, shell) {
  let best = null;
  let bestD = Infinity;
  for (const tank of world.tanks) {
    if (!tank.alive || tank.id === shell.owner) continue;
    const d = dist2(shell.x, shell.y, tank.x, tank.y);
    if (d < bestD) {
      bestD = d;
      best = tank;
    }
  }
  return best;
}

function explodeFrag(world, shell) {
  boom(world, shell.x, shell.y, FRAG.blastR, shell.ownerIndex);
  for (let i = 0; i < FRAG.shards; i++) {
    const a = (i / FRAG.shards) * TAU + Math.random() * 0.2;
    spawnShell(world, world.tanks[shell.ownerIndex] ?? world.tanks[0], {
      x: shell.x, y: shell.y, angle: a,
      speed: FRAG.shardSpeed * 0.8, radius: 3, bounces: 2, life: 1.6, kind: 'shard',
    });
  }
}

function boom(world, x, y, radius, ownerIndex) {
  world.events.push({ type: EVT.BOOM, x, y, r: radius });
  world.shake = Math.max(world.shake, 6);
  for (const tank of world.tanks) {
    if (!tank.alive) continue;
    if (dist2(x, y, tank.x, tank.y) < radius * radius) {
      applyHit(world, tank, { owner: world.tanks[ownerIndex]?.id, x, y, kind: 'boom' });
    }
  }
}

function applyHit(world, tank, shell) {
  if (tank.invuln > 0 || !tank.alive) return;
  if (tank.shield > 0) {
    tank.shield -= 1;
    tank.invuln = 0.55;
    tank.dmgFlash = 1;
    world.events.push({ type: EVT.EXPLODE, x: tank.x, y: tank.y, color: '#7ce8ff', shield: true });
    world.shake = Math.max(world.shake, 5);
    return;
  }

  const killer = world.tanks.find((t) => t.id === shell.owner);
  tank.alive = false;
  tank.deaths += 1;
  if (killer && killer !== tank) {
    killer.kills += 1;
    killer.score += 1;
  } else {
    // self destruct: the kill point goes to everyone else? classic awards nobody
    tank.score = Math.max(0, tank.score);
  }
  world.killFeed.unshift({
    killer: killer && killer !== tank ? killer.name : null,
    victim: tank.name,
    suicide: !killer || killer === tank,
    color: killer?.color.body ?? tank.color.body,
    t: 0,
  });
  if (world.killFeed.length > 5) world.killFeed.length = 5;

  world.events.push({ type: EVT.DEATH, x: tank.x, y: tank.y, color: tank.color.body });
  world.hitstop = 0.055;
  world.shake = Math.max(world.shake, 10);

  // The loser stays out until the round resets (classic Tank Trouble rules).
  tank.respawnTimer = 0;
}

/* ---------------------------------------------------------------------- */
/*  Death rays, mines, pickups                                            */
/* ---------------------------------------------------------------------- */
/** A death ray ignores walls: everything whose centre lies on the beam dies. */
function stepBeams(world, dt) {
  const beams = [];
  for (const beam of world.beams) {
    beam.t += dt;
    if (beam.t > beam.duration + 0.4) continue;

    if (beam.age === undefined) {
      beam.age = 0;
      beam.hitSet = new Set();
    }
    beam.age += dt;

    // active window: 0.10s .. duration - 0.15s
    const active = beam.age > 0.10 && beam.age < beam.duration - 0.15;
    if (active) {
      const dx = Math.cos(beam.angle);
      const dy = Math.sin(beam.angle);
      for (const tank of world.tanks) {
        if (!tank.alive || beam.hitSet.has(tank.id)) continue;
        const relX = tank.x - beam.x;
        const relY = tank.y - beam.y;
        const along = relX * dx + relY * dy;
        if (along < 0) continue;
        const perp = Math.abs(relX * -dy + relY * dx);
        if (perp <= beam.width * 0.5 + TANK.radius * 0.62) {
          beam.hitSet.add(tank.id);
          applyHit(world, tank, { owner: beam.owner, x: tank.x, y: tank.y, kind: 'deathray' });
        }
      }
    }
    beams.push(beam);
  }
  world.beams = beams;
}

/**
 * Claymore behaviour: driving over a mine only *trips* it. It then beeps for
 * MINE.fuse seconds — long enough to sprint clear — and finally detonates,
 * spraying lethal shrapnel in every direction.
 */
function stepMines(world, dt) {
  const mines = [];
  for (const mine of world.mines) {
    if (mine.dead) continue;
    mine.age += dt;
    mine.arm -= dt;
    if (mine.age > MINE.life) continue;

    if (mine.fuse === undefined) {
      // not tripped yet: look for anyone walking into it
      let tripped = false;
      for (const tank of world.tanks) {
        if (!tank.alive) continue;
        if (dist2(mine.x, mine.y, tank.x, tank.y) < MINE.triggerR * MINE.triggerR) {
          if (mine.arm <= 0) tripped = true;
          break;
        }
      }
      if (tripped) {
        mine.fuse = MINE.fuse;
        world.events.push({ type: EVT.MINE_ARMED, x: mine.x, y: mine.y, color: mine.color });
      }
    } else {
      mine.fuse -= dt;
      if (mine.fuse <= 0) {
        detonateMine(world, mine);
        continue;
      }
    }
    mines.push(mine);
  }
  world.mines = mines;
}

function detonateMine(world, mine) {
  boom(world, mine.x, mine.y, MINE.blastR, mine.ownerIndex);
  world.events.push({ type: EVT.EXPLODE, x: mine.x, y: mine.y, color: '#ffb545', big: true });
  const owner = world.tanks[mine.ownerIndex] ?? world.tanks[0];
  for (let i = 0; i < MINE.shards; i++) {
    const a = (i / MINE.shards) * TAU + world.rng() * 0.25;
    spawnShell(world, owner, {
      x: mine.x + Math.cos(a) * (MINE.radius + 2),
      y: mine.y + Math.sin(a) * (MINE.radius + 2),
      angle: a,
      speed: MINE.shardSpeed,
      radius: 3,
      bounces: 1,
      life: MINE.shardLife,
      kind: 'shard',
    });
  }
}

function spawnPickup(world) {
  const spots = world.maze.pickupSpots;
  if (!spots.length) return;
  const occupied = (s) => world.pickups.some((p) => dist2(p.x, p.y, s.x, s.y) < 90 * 90);
  const free = spots.filter((s) => !occupied(s));
  if (!free.length) return;
  const spot = free[world.rng.int(free.length)];
  const kind = DROP_TABLE[world.rng.int(DROP_TABLE.length)];
  world.pickups.push({
    id: newId(),
    kind,
    x: spot.x,
    y: spot.y,
    age: 0,
    life: 26,
    bob: world.rng() * TAU,
    dead: false,
  });
  world.events.push({ type: EVT.PICKUP, x: spot.x, y: spot.y, spawn: true, kind, color: WEAPONS[kind].color });
}

function stepPickups(world, dt) {
  const list = [];
  for (const pickup of world.pickups) {
    pickup.age += dt;
    pickup.bob += dt * 2.4;
    if (pickup.age > pickup.life) continue;
    let takenBy = null;
    for (const tank of world.tanks) {
      if (!tank.alive) continue;
      const rr = PICKUP.radius + TANK.radius;
      if (dist2(pickup.x, pickup.y, tank.x, tank.y) < rr * rr) {
        takenBy = tank;
        break;
      }
    }
    if (takenBy) {
      grantPickup(world, takenBy, pickup.kind);
      world.events.push({ type: EVT.PICKUP, x: pickup.x, y: pickup.y, kind: pickup.kind, color: WEAPONS[pickup.kind].color, taken: true });
      continue;
    }
    list.push(pickup);
  }
  world.pickups = list;
}

export function grantPickup(world, tank, kind) {
  const w = WEAPONS[kind];
  if (kind === 'shield') {
    tank.shield = Math.min(2, tank.shield + 1);
    return;
  }
  tank.weapon = kind;
  tank.ammo = w.ammo;
  tank.fireTimer = Math.min(tank.fireTimer, 0.08);
}

/* ---------------------------------------------------------------------- */
/*  Particles (purely visual but kept in sim so headless runs stay honest) */
/* ---------------------------------------------------------------------- */
function stepParticles(world, dt) {
  const list = [];
  for (const p of world.particles) {
    p.age += dt;
    if (p.age > p.life) continue;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vx *= 1 - p.drag * dt;
    p.vy *= 1 - p.drag * dt;
    list.push(p);
  }
  world.particles = list;
}

export function spawnParticles(world, x, y, count, opts = {}) {
  for (let i = 0; i < count; i++) {
    const a = opts.angle !== undefined ? opts.angle + (Math.random() - 0.5) * (opts.spread ?? TAU) : Math.random() * TAU;
    const sp = (opts.speed ?? 120) * (0.35 + Math.random() * 0.9);
    world.particles.push({
      x, y,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp,
      age: 0,
      life: (opts.life ?? 0.5) * (0.6 + Math.random() * 0.8),
      size: (opts.size ?? 3) * (0.6 + Math.random() * 0.8),
      color: opts.color ?? '#ffb545',
      drag: opts.drag ?? 2.4,
      glow: opts.glow ?? true,
    });
  }
}

/* ---------------------------------------------------------------------- */
/*  Round end detection                                                   */
/* ---------------------------------------------------------------------- */
function checkRoundEnd(world) {
  const aliveTanks = world.tanks.filter((t) => t.alive);
  if (aliveTanks.length <= 1) {
    const winner = aliveTanks[0] ?? null;
    world.state = 'roundOver';
    world.stateTimer = MATCH.roundOverDelay;
    world.winner = winner;
    world.events.push({ type: EVT.ROUND_END, winner: winner?.index ?? -1 });
    for (let i = 0; i < 26; i++) {
      spawnParticles(world, winner?.x ?? WORLD.width / 2, winner?.y ?? WORLD.height / 2, 1, {
        color: winner?.color.body ?? '#fff',
        speed: 200, life: 0.9, size: 4,
      });
    }
    return true;
  }
  return false;
}

/* ---------------------------------------------------------------------- */
/*  Snapshot helpers (network + tests)                                    */
/* ---------------------------------------------------------------------- */
/**
 * Final ranking for the results screen. Score first, then kills, then fewer
 * deaths, then seat order — deterministic so a tie never reshuffles between
 * two renders of the same scoreboard.
 */
export function rankPlayers(world) {
  return world.tanks
    .map((tank, seat) => ({ tank, seat }))
    .sort((a, b) =>
      b.tank.score - a.tank.score ||
      b.tank.kills - a.tank.kills ||
      a.tank.deaths - b.tank.deaths ||
      a.seat - b.seat)
    .map((entry) => entry.tank);
}

export function snapshotWorld(world) {
  return {
    t: world.time,
    state: world.state,
    round: world.round,
    roundSeed: world.roundSeed,
    tanks: world.tanks.map((t) => ({
      i: t.index, x: +t.x.toFixed(2), y: +t.y.toFixed(2), a: +t.angle.toFixed(3),
      tt: +t.turret.toFixed(3), alive: t.alive, score: t.score, weapon: t.weapon, ammo: t.ammo,
      shield: t.shield,
    })),
    shells: world.shells.map((s) => ({
      x: +s.x.toFixed(1), y: +s.y.toFixed(1), a: +s.angle.toFixed(2), k: s.kind,
    })),
    pickups: world.pickups.map((p) => ({ x: p.x, y: p.y, k: p.kind })),
  };
}

export { nextEntityId };
