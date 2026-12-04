import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMaze,
  castRay,
  isWallAtBlock,
  buildDistanceField,
  sampleField,
  lineOfSight,
  resolveCircle,
  thickLineBlocked,
  descendField,
} from '../js/core/maze.js';
import { makeRng, rayVsRect, angleDelta, approachAngle, hashSeed, codeToSeed } from '../js/core/math.js';

test('math: angleDelta wraps to (-PI, PI]', () => {
  assert.ok(Math.abs(angleDelta(0, Math.PI * 1.9) - -0.1 * Math.PI) < 1e-9);
  assert.ok(Math.abs(angleDelta(3.0, -3.0) - (Math.PI * 2 - 6.0)) < 1e-9);
  assert.equal(angleDelta(1, 1), 0);
});

test('math: approachAngle never overshoots', () => {
  assert.equal(approachAngle(0, 1, 1), 1);
  assert.ok(Math.abs(approachAngle(0, 1, 5) - 1) < 1e-12);
  // wrapping the short way round
  assert.ok(Math.abs(approachAngle(3.0, -3.0, 5) + 3.0 + 0.0) < 1e-9);
});

test('math: seeded rng is stable across instances', () => {
  const a = makeRng(1234);
  const b = makeRng(1234);
  for (let i = 0; i < 50; i++) assert.equal(a(), b());
});

test('math: codeToSeed is case insensitive', () => {
  assert.equal(codeToSeed('AB12'), codeToSeed('ab12'));
  assert.notEqual(codeToSeed('AB12'), codeToSeed('AB13'));
  assert.equal(typeof hashSeed('x'), 'number');
});

test('math: rayVsRect hits expected face', () => {
  const hit = rayVsRect(0, 20, 1, 0, 100, 0, 40, 40);
  assert.ok(hit);
  assert.ok(Math.abs(hit.t - 100) < 1e-9);
  assert.equal(hit.nx, -1);
  const miss = rayVsRect(0, 500, 1, 0, 100, 0, 40, 40);
  assert.equal(miss, null);
});

/* ------------------------------------------------------------------ */
/*  Maze invariants over many seeds                                    */
/* ------------------------------------------------------------------ */
test('maze: every floor tile is reachable from the largest spawn (100 seeds)', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const maze = createMaze(seed);
    const spawn = maze.spawnPoints[0];
    const field = buildDistanceField(maze, spawn.x, spawn.y);
    let floor = 0;
    let reached = 0;
    for (let i = 0; i < maze.grid.length; i++) {
      if (maze.grid[i] === 0) {
        floor++;
        if (field[i] >= 0) reached++;
      }
    }
    const total = maze.w * maze.h;
    assert.ok(floor > total * 0.45, `seed ${seed}: too little floor (${floor}/${total})`);
    assert.ok(floor < total * 0.75, `seed ${seed}: too much floor (${floor}/${total})`);
    assert.equal(reached, floor, `seed ${seed}: ${floor - reached} unreachable tiles`);
  }
});

test('maze: spawn points are inside floor and spread apart', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const maze = createMaze(seed);
    assert.equal(maze.spawnPoints.length, 4, `seed ${seed} spawn count`);
    for (const s of maze.spawnPoints) {
      assert.equal(isWallAtBlock(maze, s.x, s.y), false, `seed ${seed} spawn in wall`);
    }
    for (let i = 0; i < maze.spawnPoints.length; i++) {
      for (let j = i + 1; j < maze.spawnPoints.length; j++) {
        const a = maze.spawnPoints[i];
        const b = maze.spawnPoints[j];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        assert.ok(d > 220, `seed ${seed} spawns ${i}/${j} only ${d.toFixed(0)}px apart`);
      }
    }
  }
});

test('maze: pickup spots sit on open floor', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const maze = createMaze(seed);
    assert.ok(maze.pickupSpots.length >= 8);
    for (const s of maze.pickupSpots) {
      assert.equal(isWallAtBlock(maze, s.x, s.y), false, `seed ${seed} pickup in wall`);
    }
  }
});

test('maze: identical seed => identical layout', () => {
  const a = createMaze(777);
  const b = createMaze(777);
  assert.deepEqual(Array.from(a.grid), Array.from(b.grid));
  assert.deepEqual(a.spawnPoints.map((s) => [s.x, s.y]), b.spawnPoints.map((s) => [s.x, s.y]));
});

test('maze: merged wall rects cover exactly the wall cells', () => {
  for (let seed = 1; seed <= 15; seed++) {
    const maze = createMaze(seed);
    let area = 0;
    for (const r of maze.rects) area += (r.w / maze.block) * (r.h / maze.block);
    let cells = 0;
    for (let i = 0; i < maze.grid.length; i++) if (maze.grid[i]) cells++;
    assert.equal(area, cells, `seed ${seed} rect coverage`);
  }
});

/* ------------------------------------------------------------------ */
/*  Raycast / reflection geometry                                      */
/* ------------------------------------------------------------------ */
test('raycast: axis ray stops at first wall', () => {
  const maze = createMaze(5);
  // find a wall block, cast a ray into it and check impact tile really is a wall
  for (let y = 60; y < 600; y += 40) {
    for (let x = 60; x < 1200; x += 40) {
      if (isWallAtBlock(maze, x, y)) continue;
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.6, 0.8], [-0.8, 0.6]];
      for (const [dx, dy] of dirs) {
        const hit = castRay(maze, x, y, dx, dy, 3000);
        if (!hit.hit) continue;
        const ix = hit.x + dx * 0.6;
        const iy = hit.y + dy * 0.6;
        assert.equal(isWallAtBlock(maze, ix, iy), true, `ray into wall failed at ${x},${y}`);
        assert.ok(hit.dist > 0);
      }
    }
  }
});

test('raycast: reflection preserves incidence angle (mirror law)', () => {
  const maze = createMaze(9);
  const rng = makeRng(42);
  let tested = 0;
  for (let n = 0; n < 400 && tested < 120; n++) {
    const x = rng.range(40, 1240);
    const y = rng.range(40, 680);
    if (isWallAtBlock(maze, x, y)) continue;
    const a = rng.range(0, Math.PI * 2);
    let dx = Math.cos(a);
    let dy = Math.sin(a);
    const hit = castRay(maze, x, y, dx, dy, 3000);
    if (!hit.hit) continue;
    tested++;
    const dot = dx * hit.nx + dy * hit.ny;
    assert.ok(dot < 0, 'ray should hit the front face of a wall');
    // reflected director
    const rx = dx - 2 * dot * hit.nx;
    const ry = dy - 2 * dot * hit.ny;
    // angle with normal is mirrored: incident angle == reflected angle
    const inc = Math.acos(Math.min(1, Math.max(-1, -dot)));
    const ref = Math.acos(Math.min(1, Math.max(-1, rx * hit.nx + ry * hit.ny)));
    assert.ok(Math.abs(inc - ref) < 1e-6);
    // reflected ray must leave the wall (not immediately re-enter)
    const probe = castRay(maze, hit.x + rx * 0.5, hit.y + ry * 0.5, rx, ry, 4);
    assert.equal(probe.hit && probe.dist < 0.4, false, 'reflection immediately re-hits');
  }
  assert.ok(tested > 50, `only ${tested} reflections sampled`);
});

test('raycast: corner double bounce escapes the corner', () => {
  const maze = createMaze(11);
  let x = 200;
  let y = 200;
  let dx = 1;
  let dy = 0.0001;
  for (let i = 0; i < 30; i++) {
    const hit = castRay(maze, x, y, dx, dy, 3000);
    if (!hit.hit) break;
    x = hit.x + hit.nx * 0.5;
    y = hit.y + hit.ny * 0.5;
    const dot = dx * hit.nx + dy * hit.ny;
    dx = dx - 2 * dot * hit.nx;
    dy = dy - 2 * dot * hit.ny;
    const l = Math.hypot(dx, dy);
    dx /= l;
    dy /= l;
    assert.equal(isWallAtBlock(maze, x, y), false, 'bounce ended inside a wall');
  }
});

test('los: same tile always visible, clear corridor line is visible', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const maze = createMaze(seed);
    const sp = maze.spawnPoints[0];
    assert.equal(lineOfSight(maze, sp.x, sp.y, sp.x, sp.y), true);
    // pick another spawn; check consistency with the DDA result
    const other = maze.spawnPoints[1];
    const dx = other.x - sp.x;
    const dy = other.y - sp.y;
    const len = Math.hypot(dx, dy);
    const hit = castRay(maze, sp.x, sp.y, dx / len, dy / len, len);
    const expect = !hit.hit || hit.dist >= len - 0.001;
    assert.equal(lineOfSight(maze, sp.x, sp.y, other.x, other.y), expect);
  }
});

test('thickLineBlocked is conservative near walls', () => {
  const maze = createMaze(21);
  for (let i = 0; i < 60; i++) {
    const x = 60 + (i * 97) % 1100;
    const y = 60 + (i * 61) % 600;
    if (isWallAtBlock(maze, x, y)) continue;
    assert.equal(thickLineBlocked(maze, x, y, x, y, 12), false);
  }
});

/* ------------------------------------------------------------------ */
/*  Collision resolution                                               */
/* ------------------------------------------------------------------ */
test('resolveCircle pushes tanks out of walls', () => {
  const maze = createMaze(31);
  const rng = makeRng(7);
  let checked = 0;
  for (let i = 0; i < 500 && checked < 60; i++) {
    const x = rng.range(20, 1260);
    const y = rng.range(20, 700);
    const res = resolveCircle(maze, x, y, 12);
    if (!res) {
      assert.equal(isWallAtBlock(maze, x, y), false);
      continue;
    }
    checked++;
    assert.ok(res.depth > 0);
    assert.equal(isWallAtBlock(maze, res.x, res.y), false, 'push-out landed in a wall');
    assert.ok(res.depth > 0);
  }
});

/* ------------------------------------------------------------------ */
/*  Distance field + navigation                                        */
/* ------------------------------------------------------------------ */
test('distance field: monotone downhill to target', () => {
  const maze = createMaze(77);
  const target = maze.spawnPoints[2];
  const field = buildDistanceField(maze, target.x, target.y);
  const start = maze.spawnPoints[0];
  let cur = { x: start.x, y: start.y };
  let last = sampleField(maze, field, cur.x, cur.y);
  assert.ok(last > 0);
  for (let i = 0; i < 200; i++) {
    const next = descendField(maze, field, cur.x, cur.y, 2);
    if (!next) break;
    cur = next;
    const d = sampleField(maze, field, cur.x, cur.y);
    assert.ok(d <= last, 'distance field went uphill');
    last = d;
    if (d === 0) break;
  }
  assert.equal(last, 0, 'never reached the target');
});
