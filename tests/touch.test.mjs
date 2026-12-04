import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, stepWorld } from '../js/core/world.js';
import { createInput, sampleInputs, STICK } from '../js/ui/input.js';
import { TANK } from '../js/core/constants.js';
import { angleDelta } from '../js/core/math.js';
import { isWallAtBlock } from '../js/core/maze.js';

function arena(seed = 3) {
  const w = createWorld({
    seed, players: 2,
    playerSpecs: [{ type: 'human' }, { type: 'human' }],
    pickupsEnabled: false, targetScore: 99,
  });
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120);
  return w;
}

/** Park a tank in open floor so heading tests are not fighting a wall. */
function openSpot(w) {
  for (let y = 80; y < 560; y += 32) {
    for (let x = 80; x < 1180; x += 32) {
      let clear = true;
      for (const [ox, oy] of [[0, 0], [40, 0], [-40, 0], [0, 40], [0, -40]]) {
        if (isWallAtBlock(w.maze, x + ox, y + oy)) { clear = false; break; }
      }
      if (clear) return { x, y };
    }
  }
  return { x: 100, y: 100 };
}

const touch = (moveAngle, moveMag = 1, extra = {}) => ([{
  throttle: 0, turn: 0, fire: false, aim: null, moveAngle, moveMag, ...extra,
}]);

test('touch: stick heading is absolute — the tank turns to face it', () => {
  for (const heading of [0, Math.PI / 2, Math.PI, -Math.PI / 2, 0.8, -2.2]) {
    const w = arena();
    const me = w.tanks[0];
    const spot = openSpot(w);
    me.x = spot.x; me.y = spot.y;
    me.angle = 0; me.vx = 0; me.vy = 0;
    const input = createInput();

    for (let i = 0; i < 90; i++) {
      sampleInputs(input, w, { touchSeats: touch(heading) });
      stepWorld(w, 1 / 120);
    }
    // Facing the requested heading (or reversed onto it, which is the same
    // line of travel) rather than having been rotated by a turn rate.
    const err = Math.abs(angleDelta(me.angle, heading));
    const flipped = Math.abs(angleDelta(me.angle, heading + Math.PI));
    assert.ok(Math.min(err, flipped) < 0.25,
      `heading ${heading.toFixed(2)}: ended at ${me.angle.toFixed(2)}`);
  }
});

test('touch: tank actually travels in the stick direction, not just rotates', () => {
  for (const heading of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
    const w = arena(11);
    const me = w.tanks[0];
    const spot = openSpot(w);
    me.x = spot.x; me.y = spot.y;
    me.angle = heading; me.vx = 0; me.vy = 0;
    const from = { x: me.x, y: me.y };
    const input = createInput();

    for (let i = 0; i < 60; i++) {
      sampleInputs(input, w, { touchSeats: touch(heading) });
      stepWorld(w, 1 / 120);
    }
    const dx = me.x - from.x;
    const dy = me.y - from.y;
    const travelled = Math.hypot(dx, dy);
    assert.ok(travelled > 14, `only moved ${travelled.toFixed(1)}px on ${heading}`);
    // displacement must point roughly along the requested heading
    const got = Math.atan2(dy, dx);
    assert.ok(Math.abs(angleDelta(got, heading)) < 0.5,
      `moved towards ${got.toFixed(2)} instead of ${heading.toFixed(2)}`);
  }
});

test('touch: pushing backwards reverses instead of spinning 180°', () => {
  const w = arena(21);
  const me = w.tanks[0];
  const spot = openSpot(w);
  me.x = spot.x; me.y = spot.y;
  me.angle = 0;            // facing +X
  me.vx = 0; me.vy = 0;
  const input = createInput();
  const startAngle = me.angle;

  // ask for the exact opposite direction
  for (let i = 0; i < 24; i++) {
    sampleInputs(input, w, { touchSeats: touch(Math.PI) });
    stepWorld(w, 1 / 120);
  }
  // hull should still be roughly on the original axis (it reversed), and it
  // should be moving in -X
  assert.ok(Math.abs(angleDelta(me.angle, startAngle)) < 0.6,
    `hull swung to ${me.angle.toFixed(2)} instead of reversing`);
  assert.ok(me.vx < -5, `expected to reverse along -X, vx=${me.vx.toFixed(1)}`);
});

test('touch: releasing the stick stops the tank', () => {
  const w = arena(31);
  const me = w.tanks[0];
  const spot = openSpot(w);
  me.x = spot.x; me.y = spot.y;
  const input = createInput();

  for (let i = 0; i < 60; i++) {
    sampleInputs(input, w, { touchSeats: touch(0) });
    stepWorld(w, 1 / 120);
  }
  assert.ok(Math.hypot(me.vx, me.vy) > 20, 'should be rolling');

  for (let i = 0; i < 120; i++) {
    sampleInputs(input, w, { touchSeats: touch(null, 0) });
    stepWorld(w, 1 / 120);
  }
  assert.ok(Math.hypot(me.vx, me.vy) < 6, `still moving at ${Math.hypot(me.vx, me.vy).toFixed(1)}`);
  assert.equal(me.input.moveAngle, null, 'stale heading must be cleared');
});

test('touch: partial deflection drives slower than full tilt', () => {
  const run = (mag) => {
    const w = arena(41);
    const me = w.tanks[0];
    const spot = openSpot(w);
    me.x = spot.x; me.y = spot.y;
    me.angle = 0; me.vx = 0; me.vy = 0;
    const input = createInput();
    for (let i = 0; i < 70; i++) {
      sampleInputs(input, w, { touchSeats: touch(0, mag) });
      stepWorld(w, 1 / 120);
    }
    return Math.hypot(me.vx, me.vy);
  };
  const slow = run(0.35);
  const fast = run(1);
  assert.ok(slow < fast * 0.75, `half tilt ${slow.toFixed(1)} vs full ${fast.toFixed(1)}`);
});

test('touch: keyboard still uses rotate-and-advance (no heading leak)', () => {
  const w = arena(51);
  const me = w.tanks[0];
  const input = createInput();
  input.keys = new Set(['KeyD']);          // rotate right
  sampleInputs(input, w, {});
  assert.equal(me.input.moveAngle, null, 'keyboard must not set an absolute heading');
  assert.equal(me.input.turn, 1);
});

test('touch: a touch-driven tank never ends up inside a wall', () => {
  const w = arena(61);
  const me = w.tanks[0];
  const input = createInput();
  // sweep the stick through a full circle while driving
  for (let i = 0; i < 120 * 12; i++) {
    const heading = (i / 240) * Math.PI * 2;
    sampleInputs(input, w, { touchSeats: touch(heading) });
    stepWorld(w, 1 / 120);
    assert.equal(isWallAtBlock(w.maze, me.x, me.y), false, 'drove into a wall');
  }
});

test('touch: stick geometry has a usable dead zone', () => {
  assert.ok(STICK.dead > 0 && STICK.dead < STICK.radius);
  assert.ok(STICK.radius <= STICK.base, 'full tilt must be reachable inside the base');
});
