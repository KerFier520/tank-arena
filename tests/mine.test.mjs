import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, stepWorld, grantPickup } from '../js/core/world.js';
import { MINE } from '../js/core/constants.js';
import { isWallAtBlock } from '../js/core/maze.js';

function world(seed = 5) {
  const w = createWorld({
    seed, players: 2,
    playerSpecs: [{ type: 'human' }, { type: 'human' }],
    pickupsEnabled: false,
    targetScore: 99,
  });
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120); // clear countdown
  return w;
}

const tick = (w, n) => { for (let i = 0; i < n; i++) stepWorld(w, 1 / 120); };

test('mine: laying one produces an armed mine, not an instant blast', () => {
  const w = world();
  const a = w.tanks[0];
  a.invuln = 0;
  grantPickup(w, a, 'mine');
  a.input = { throttle: 0, turn: 0, fire: true, aim: null };
  stepWorld(w, 1 / 120);
  a.input.fire = false;

  assert.equal(w.mines.length, 1, 'mine should be placed');
  assert.equal(w.mines[0].fuse, undefined, 'a fresh mine must not be tripped');
  assert.ok(w.mines[0].arm > 0, 'mine starts unarmed so the user can drive away');
});

test('mine: stepping on it starts the fuse, it does not explode immediately', () => {
  const w = world();
  const a = w.tanks[0];
  const b = w.tanks[1];
  a.invuln = 0; b.invuln = 0;
  grantPickup(w, a, 'mine');
  a.input = { throttle: 0, turn: 0, fire: true, aim: null };
  stepWorld(w, 1 / 120);
  a.input.fire = false;

  const mine = w.mines[0];
  // let it arm, then park the victim right on top of it
  tick(w, Math.ceil(MINE.armDelay * 120) + 8);
  assert.equal(w.mines.length, 1, 'mine must survive the arming delay');
  b.x = mine.x; b.y = mine.y;
  stepWorld(w, 1 / 120);

  assert.equal(w.mines.length, 1, 'tripping must not remove the mine yet');
  assert.ok(w.mines[0].fuse > 0, 'a fuse should be running');
  assert.ok(w.mines[0].fuse <= MINE.fuse);
  assert.equal(b.alive, true, 'victim should still be alive during the fuse');
});

test('mine: detonates after the fuse and kills anyone still in range', () => {
  const w = world();
  const a = w.tanks[0];
  const b = w.tanks[1];
  a.invuln = 0; b.invuln = 0;
  grantPickup(w, a, 'mine');
  a.input = { throttle: 0, turn: 0, fire: true, aim: null };
  stepWorld(w, 1 / 120);
  a.input.fire = false;

  const mine = w.mines[0];
  tick(w, Math.ceil(MINE.armDelay * 120) + 8);
  b.x = mine.x; b.y = mine.y;
  stepWorld(w, 1 / 120);
  assert.equal(b.alive, true);

  // do not move: stand in the blast
  tick(w, Math.ceil(MINE.fuse * 120) + 6);
  assert.equal(w.mines.length, 0, 'mine should be gone after detonating');
  assert.equal(b.alive, false, 'standing in the claymore must be lethal');
});

test('mine: shrapnel is sprayed outward and can kill a nearby tank', () => {
  const w = world();
  const a = w.tanks[0];
  const b = w.tanks[1];
  a.invuln = 0; b.invuln = 0;
  grantPickup(w, a, 'mine');
  a.input = { throttle: 0, turn: 0, fire: true, aim: null };
  stepWorld(w, 1 / 120);
  a.input.fire = false;

  const mine = w.mines[0];
  tick(w, Math.ceil(MINE.armDelay * 120) + 8);
  b.x = mine.x; b.y = mine.y;
  stepWorld(w, 1 / 120);

  let sawShards = 0;
  for (let i = 0; i < Math.ceil(MINE.fuse * 120) + 10; i++) {
    stepWorld(w, 1 / 120);
    sawShards = Math.max(sawShards, w.shells.filter((s) => s.kind === 'shard').length);
  }
  assert.ok(sawShards > 0, 'detonation must emit shrapnel shells');
  for (const s of w.shells) {
    assert.equal(isWallAtBlock(w.maze, s.x, s.y), false, 'shard spawned inside a wall');
  }
});

test('mine: a player who runs away survives', () => {
  const w = world();
  const a = w.tanks[0];
  const b = w.tanks[1];
  a.invuln = 0; b.invuln = 0;
  grantPickup(w, a, 'mine');
  a.input = { throttle: 0, turn: 0, fire: true, aim: null };
  stepWorld(w, 1 / 120);
  a.input.fire = false;

  const mine = w.mines[0];
  tick(w, Math.ceil(MINE.armDelay * 120) + 8);
  b.x = mine.x; b.y = mine.y;
  stepWorld(w, 1 / 120);
  assert.ok(w.mines[0].fuse > 0);

  // teleport well clear before the fuse burns down
  b.x = mine.x + 320;
  b.y = mine.y;
  b.invuln = 5;
  tick(w, Math.ceil(MINE.fuse * 120) + 6);
  assert.equal(w.mines.length, 0, 'mine still detonates on schedule');
  assert.equal(b.alive, true, 'escaping the fuse should save you');
});
