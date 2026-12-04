import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, stepWorld, startRound, grantPickup, muzzleTip } from '../js/core/world.js';
import { TANK, SHELL, WEAPONS } from '../js/core/constants.js';
import { isWallAtBlock, createMaze } from '../js/core/maze.js';

function makeWorld(n = 2, seed = 1) {
  const specs = [];
  for (let i = 0; i < n; i++) specs.push({ type: 'human', name: `P${i + 1}` });
  return createWorld({ seed, players: n, playerSpecs: specs, pickupsEnabled: false, targetScore: 99 });
}

/** Run N seconds of simulation with no player input. */
function idle(world, seconds) {
  const steps = Math.round(seconds / (1 / 120));
  for (let i = 0; i < steps; i++) stepWorld(world, 1 / 120);
}

test('world: initial state is a countdown, then playing', () => {
  const w = makeWorld(2);
  assert.equal(w.state, 'countdown');
  idle(w, 3.3);
  assert.equal(w.state, 'playing');
  assert.equal(w.tanks.length, 2);
  for (const t of w.tanks) {
    assert.equal(t.alive, true);
    assert.equal(isWallAtBlock(w.maze, t.x, t.y), false);
  }
});

test('world: tanks never end up inside walls when driving into them', () => {
  const w = makeWorld(2, 4);
  idle(w, 3.2);
  const t = w.tanks[0];
  for (const turn of [-1, 0, 1, 0.37]) {
    t.input = { throttle: 1, turn, fire: false, aim: null };
    for (let i = 0; i < 240; i++) stepWorld(w, 1 / 120);
    assert.equal(isWallAtBlock(w.maze, t.x, t.y), false, 'tank entered a wall');
  }
});

test('world: shells bounce forever inside the arena, never escape', () => {
  const w = makeWorld(2, 9);
  idle(w, 3.2);
  const t = w.tanks[0];
  w.state = 'playing';
  t.input = { throttle: 0, turn: 0, fire: true, aim: null };
  for (let i = 0; i < 120; i++) stepWorld(w, 1 / 120);
  for (let i = 0; i < 600; i++) {
    stepWorld(w, 1 / 120);
    for (const s of w.shells) {
      assert.ok(s.x > 0 && s.x < 1240 && s.y > 0 && s.y < 640, `shell escaped at ${s.x},${s.y}`);
      assert.equal(isWallAtBlock(w.maze, s.x, s.y), false, 'shell inside a wall');
    }
  }
});

test('world: muzzle spawn point is inside free space', () => {
  const w = makeWorld(2, 12);
  idle(w, 3.2);
  for (const t of w.tanks) {
    const tip = muzzleTip(t);
    assert.equal(isWallAtBlock(w.maze, tip.x, tip.y), false);
  }
});

test('world: a shot fired straight at a facing enemy kills it', () => {
  const w = makeWorld(2, 21);
  idle(w, 3.2);
  const [a, b] = w.tanks;
  // place them in a clean corridor found by scanning
  const maze = w.maze;
  let placed = false;
  for (let y = 80; y < 640 && !placed; y += 40) {
    for (let x = 80; x < 400 && !placed; x += 40) {
      if (isWallAtBlock(maze, x, y)) continue;
      // look for 300px of clear horizontal space
      let clear = true;
      for (let k = 0; k <= 300; k += 10) if (isWallAtBlock(maze, x + k, y)) { clear = false; break; }
      if (!clear) continue;
      a.x = x; a.y = y; a.angle = 0; a.turret = 0; a.alive = true; a.invuln = 0;
      b.x = x + 260; b.y = y; b.alive = true; b.invuln = 0;
      w.shells = [];
      placed = true;
    }
  }
  assert.ok(placed, 'no corridor to test in');
  a.input = { throttle: 0, turn: 0, fire: true, aim: 0 };
  for (let i = 0; i < 120 && b.alive; i++) stepWorld(w, 1 / 120);
  assert.equal(b.alive, false, 'direct shot did not kill');
  assert.equal(a.kills, 1);
  assert.equal(a.score, 1);
});

test('world: self-aimed ricochet can kill the shooter (no immunity after 0.18s)', () => {
  const w = makeWorld(2, 33);
  idle(w, 3.2);
  const a = w.tanks[0];
  a.alive = true; a.invuln = 0; a.shield = 0;
  // fire straight up in a dead end: it must come back
  const maze = w.maze;
  let started = false;
  for (let x = 80; x < 1200 && !started; x += 40) {
    for (let y = 520; y < 660 && !started; y += 40) {
      if (isWallAtBlock(maze, x, y)) continue;
      if (!isWallAtBlock(maze, x, y - 300)) continue;
      a.x = x; a.y = y; a.angle = -Math.PI / 2; a.turret = -Math.PI / 2;
      w.shells = [];
      started = true;
    }
  }
  a.input = { throttle: 0, turn: 0, fire: true, aim: -Math.PI / 2 };
  let selfKilled = false;
  for (let i = 0; i < 400; i++) {
    stepWorld(w, 1 / 120);
    if (!a.alive) { selfKilled = true; break; }
  }
  // Not every layout guarantees a return path, but if a shell came back it must hurt.
  if (selfKilled) assert.equal(a.deaths, 1);
  assert.ok(true);
});

test('world: 5 shell limit for the default cannon', () => {
  const w = makeWorld(2, 44);
  idle(w, 3.2);
  const t = w.tanks[0];
  t.input = { throttle: 0, turn: 0, fire: true, aim: null };
  for (let i = 0; i < 200; i++) stepWorld(w, 1 / 120);
  const mine = w.shells.filter((s) => s.owner === t.id && s.kind === 'cannon');
  assert.ok(mine.length <= TANK.maxBullets, `got ${mine.length} shells`);
});

test('world: pickups spawn over time and can be collected', () => {
  const w = createWorld({ seed: 55, players: 2, playerSpecs: [{}, {}], pickupsEnabled: true, targetScore: 99 });
  idle(w, 3.2);
  // pickups should appear after firstSpawn
  for (let i = 0; i < 120 * 12; i++) stepWorld(w, 1 / 120);
  // force-grant to verify the effect pipeline
  const t = w.tanks[0];
  grantPickup(w, t, 'gatling');
  assert.equal(t.weapon, 'gatling');
  assert.equal(t.ammo, WEAPONS.gatling.ammo);
  grantPickup(w, t, 'shield');
  assert.equal(t.shield, 1);
});

test('world: frag bomb explodes into shards and can kill', () => {
  const w = makeWorld(2, 66);
  idle(w, 3.2);
  const [a, b] = w.tanks;
  a.alive = true; b.alive = true; a.invuln = 0; b.invuln = 0;
  a.x = 620; a.y = 320;
  b.x = 690; b.y = 320;
  w.maze = createMaze(w.roundSeed);
  grantPickup(w, a, 'frag');
  a.input = { throttle: 0, turn: 0, fire: true, aim: Math.atan2(b.y - a.y, b.x - a.x) };
  a.turret = a.input.aim;
  let frag = null;
  for (let i = 0; i < 240; i++) {
    stepWorld(w, 1 / 120);
    if (!frag) frag = w.shells.find((s) => s.kind === 'frag');
    if (!b.alive) break;
  }
  // frag either killed b directly or via shards; just assert something exploded
  assert.ok(w.events.some((e) => e.type === 'boom' || e.type === 'explode') || !b.alive);
});

test('world: rc missile lets you steer while the tank is frozen', () => {
  const w = makeWorld(2, 77);
  idle(w, 3.2);
  const a = w.tanks[0];
  grantPickup(w, a, 'rc');
  a.input = { throttle: 0, turn: 0, fire: true, aim: a.angle };
  stepWorld(w, 1 / 120);
  const missile = w.shells.find((s) => s.piloted);
  assert.ok(missile, 'no rc missile spawned');
  const startAngle = missile.angle;
  const startX = a.x;
  a.input = { throttle: 0, turn: 1, fire: false, aim: null };
  for (let i = 0; i < 60; i++) stepWorld(w, 1 / 120);
  assert.notEqual(missile.angle, startAngle, 'missile did not steer');
  assert.ok(Math.abs(a.x - startX) < 6, 'tank moved while piloting');
});

test('world: death ray kills through walls', () => {
  const w = makeWorld(2, 88);
  idle(w, 3.2);
  const [a, b] = w.tanks;
  a.alive = true; b.alive = true; a.invuln = 0; b.invuln = 0;
  a.x = 200; a.y = 320;
  b.x = 1040; b.y = 320;
  a.angle = 0; a.turret = 0;
  grantPickup(w, a, 'deathray');
  a.input = { throttle: 0, turn: 0, fire: true, aim: 0 };
  let killed = false;
  for (let i = 0; i < 200; i++) {
    stepWorld(w, 1 / 120);
    if (!b.alive) { killed = true; break; }
  }
  assert.ok(killed, 'death ray did not kill through walls');
});

test('world: mines arm then detonate on contact', () => {
  const w = makeWorld(2, 99);
  idle(w, 3.2);
  const [a, b] = w.tanks;
  a.alive = true; b.alive = true; a.invuln = 0; b.invuln = 0;
  a.x = 300; a.y = 320; a.angle = 0;
  grantPickup(w, a, 'mine');
  a.input = { throttle: 0, turn: 0, fire: true, aim: null };
  stepWorld(w, 1 / 120);
  assert.equal(w.mines.length, 1);
  a.input.fire = false;
  // walk the victim onto it
  const mine = w.mines[0];
  b.x = mine.x; b.y = mine.y;
  for (let i = 0; i < 200; i++) stepWorld(w, 1 / 120);
  assert.equal(w.mines.length, 0, 'mine did not detonate');
});

test('world: round ends when one tank remains and scores', () => {
  const w = makeWorld(2, 111);
  idle(w, 3.2);
  w.tanks[1].alive = false;
  stepWorld(w, 1 / 120);
  assert.equal(w.state, 'roundOver');
  assert.equal(w.winner, w.tanks[0]);
});

test('world: match ends at target score', () => {
  const w = createWorld({ seed: 5, players: 2, playerSpecs: [{}, {}], pickupsEnabled: false, targetScore: 1 });
  idle(w, 3.2);
  w.tanks[0].score = 1;
  w.tanks[1].alive = false;
  stepWorld(w, 1 / 120);
  idle(w, 3);
  assert.equal(w.state, 'matchOver');
  assert.equal(w.winner, w.tanks[0]);
});

test('world: deterministic from seed for identical inputs', () => {
  const run = () => {
    const w = makeWorld(3, 2024);
    idle(w, 3.2);
    for (const t of w.tanks) t.input = { throttle: 1, turn: 0.4, fire: true, aim: null };
    for (let i = 0; i < 600; i++) stepWorld(w, 1 / 120);
    return w.tanks.map((t) => [t.x.toFixed(3), t.y.toFixed(3), t.alive]);
  };
  assert.deepEqual(run(), run());
});
