import { test } from 'node:test';
import assert from 'node:assert/strict';
import { traceShot, solveShot, visibleEnemy, threatAt, rayCircle } from '../js/ai/ballistics.js';
import { createMaze, isWallAtBlock, castRay } from '../js/core/maze.js';
import { createWorld, stepWorld, startRound } from '../js/core/world.js';
import { TANK, SHELL } from '../js/core/constants.js';

const idx = (m, x, y) => (Math.floor(y / m.block) * m.w + Math.floor(x / m.block));

test('rayCircle: hits when aimed at the centre', () => {
  const t = rayCircle(0, 0, 1, 0, 100, 0, 20);
  assert.ok(t !== null && Math.abs(t - 80) < 1e-9);
});

test('rayCircle: misses when off to the side', () => {
  assert.equal(rayCircle(0, 0, 1, 0, 100, 100, 20), null);
});

test('rayCircle: pointing away from a circle you are outside of', () => {
  assert.equal(rayCircle(0, 0, -1, 0, 100, 0, 20), null);
});

test('traceShot: straight shot in a corridor hits a tank on the axis', () => {
  const maze = createMaze(3);
  // find a horizontal corridor
  let spot = null;
  for (let y = 80; y < 640 && !spot; y += 40) {
    for (let x = 80; x < 500 && !spot; x += 40) {
      if (isWallAtBlock(maze, x, y)) continue;
      let ok = true;
      for (let k = 0; k <= 320; k += 8) if (isWallAtBlock(maze, x + k, y)) { ok = false; break; }
      if (ok) spot = { x, y };
    }
  }
  assert.ok(spot);
  const target = { id: 7, x: spot.x + 300, y: spot.y };
  const res = traceShot(maze, spot.x, spot.y, 0, { targets: [target], ignoreOwner: 1 });
  assert.ok(res.hit, 'expected a hit');
  assert.equal(res.hit.tankId, 7);
  assert.ok(Math.abs(res.hit.dist - (300 - TANK.radius - SHELL.radius)) < 1.5);
});

test('traceShot: mirror reflection sends the shell back along a parallel line', () => {
  const maze = createMaze(3);
  const spot = findCorridor(maze);
  // fire straight into the far wall; the path should fold back
  const res = traceShot(maze, spot.x, spot.y, 0, { bounces: 4, maxLength: 3000 });
  assert.ok(res.bounces >= 1, 'no bounce happened');
  assert.ok(res.points.length >= 6);
  // every vertex must be in free space
  for (let i = 0; i < res.points.length; i += 2) {
    assert.equal(isWallAtBlock(maze, res.points[i], res.points[i + 1]), false, 'path vertex inside wall');
  }
});

test('traceShot: never re-enters a wall right after a bounce', () => {
  const maze = createMaze(4);
  const spot = findCorridor(maze);
  for (let i = 0; i < 200; i++) {
    const a = (i / 200) * Math.PI * 2;
    const res = traceShot(maze, spot.x, spot.y, a, { bounces: 5, maxLength: 3000 });
    for (let k = 2; k < res.points.length; k += 2) {
      assert.equal(isWallAtBlock(maze, res.points[k], res.points[k + 1]), false, `seed4 angle ${a} idx ${k}`);
    }
  }
});

test('solveShot: finds hits when a clear or bounced path exists', () => {
  const maze = createMaze(5);
  // --- direct line ------------------------------------------------
  let open = null;
  outer: for (let y = 48; y < 600; y += 32) {
    for (let x = 48; x < 900; x += 32) {
      if (isWallAtBlock(maze, x, y) || isWallAtBlock(maze, x + 160, y)) continue;
      let clear = true;
      for (let k = 0; k <= 160; k += 8) if (isWallAtBlock(maze, x + k, y)) { clear = false; break; }
      if (clear) { open = { x, y }; break outer; }
    }
  }
  assert.ok(open, 'no open corridor');
  const shooter = { id: 1, x: open.x, y: open.y };
  const target = { id: 2, x: open.x + 160, y: open.y };
  const direct = solveShot(maze, shooter, Math.PI, [target], { samples: 64 });
  assert.ok(direct.hit && direct.hit.tankId === 2, 'missed a target in the open');
  assert.equal(direct.bounces, 0, 'open shot should not bounce');

  // --- bank shot: target around a corner, reached by reflection ------
  let banked = false;
  for (let i = 0; i < 300 && !banked; i++) {
    const x = 48 + ((i * 97) % 1100);
    const y = 48 + ((i * 61) % 540);
    if (isWallAtBlock(maze, x, y)) continue;
    const res = solveShot(maze, { id: 1, x, y }, 0, [target], { samples: 72, spread: Math.PI * 2 });
    if (res.hit && res.bounces > 0) banked = true;
  }
  assert.ok(banked, 'never found any bank shot');
});

test('visibleEnemy: agrees with the raw line-of-sight raycast', () => {
  const w = createWorld({ seed: 17, players: 2, playerSpecs: [{}, {}], pickupsEnabled: false });
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120);
  const [a, b] = w.tanks;
  const maze = w.maze;
  let seen = 0;
  let missed = 0;

  for (let i = 0; i < 4000 && (seen < 6 || missed < 6); i++) {
    const x = 60 + ((i * 137) % 1140);
    const y = 60 + ((i * 89) % 590);
    const x2 = 60 + ((i * 313) % 1140);
    const y2 = 60 + ((i * 211) % 590);
    if (isWallAtBlock(maze, x, y) || isWallAtBlock(maze, x2, y2)) continue;
    const d = Math.hypot(x2 - x, y2 - y);
    if (d < 80) continue;

    a.x = x; a.y = y; a.alive = true;
    b.x = x2; b.y = y2; b.alive = true;

    const ang = Math.atan2(y2 - y, x2 - x);
    const ray = castRay(maze, x, y, Math.cos(ang), Math.sin(ang), d + 4);
    const clear = !ray.hit || ray.dist >= d - 2;

    const vis = visibleEnemy(maze, a, [b]);
    if (clear) {
      assert.ok(vis && vis.tank.id === b.id, `missed clear target at ${x},${y}->${x2},${y2}`);
      seen++;
    } else {
      assert.equal(vis, null, `saw through a wall at ${x},${y}->${x2},${y2}`);
      missed++;
    }
  }
  assert.ok(seen >= 6 && missed >= 6, `sampling failed seen=${seen} missed=${missed}`);
});

test('threatAt: a shell flying at you registers as dangerous', () => {
  const w = createWorld({ seed: 8, players: 2, playerSpecs: [{}, {}], pickupsEnabled: false });
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120);
  w.shells = [{
    id: 1, x: 100, y: 360, angle: 0, speed: 540, kind: 'cannon', owner: 99,
  }];
  const danger = threatAt(w, 300, 360, 0.9);
  assert.ok(danger.threat > 0.15, `threat ${danger.threat}`);
  const safe = threatAt(w, 300, 120, 0.9);
  assert.ok(safe.threat < danger.threat);
});

function findCorridor(maze) {
  for (let y = 80; y < 640; y += 40) {
    for (let x = 80; x < 500; x += 40) {
      if (isWallAtBlock(maze, x, y)) continue;
      let ok = true;
      for (let k = 0; k <= 200; k += 8) if (isWallAtBlock(maze, x + k, y)) { ok = false; break; }
      if (ok) return { x, y };
    }
  }
  return { x: 100, y: 100 };
}
