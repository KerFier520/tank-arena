import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, stepWorld, rankPlayers, startRound } from '../js/core/world.js';

function world(n = 4) {
  return createWorld({
    seed: 4321,
    players: n,
    playerSpecs: Array.from({ length: n }, () => ({ type: 'human' })),
    pickupsEnabled: false,
    targetScore: 3,
  });
}

test('rank: ordered by score', () => {
  const w = world(4);
  w.tanks[0].score = 1;
  w.tanks[1].score = 4;
  w.tanks[2].score = 2;
  w.tanks[3].score = 3;
  assert.deepEqual(rankPlayers(w).map((t) => t.index), [1, 3, 2, 0]);
});

test('rank: kills break a score tie', () => {
  const w = world(2);
  w.tanks[0].score = 2; w.tanks[0].kills = 1;
  w.tanks[1].score = 2; w.tanks[1].kills = 3;
  assert.deepEqual(rankPlayers(w).map((t) => t.index), [1, 0]);
});

test('rank: fewer deaths break a score+kills tie', () => {
  const w = world(2);
  w.tanks[0].score = 2; w.tanks[0].kills = 2; w.tanks[0].deaths = 3;
  w.tanks[1].score = 2; w.tanks[1].kills = 2; w.tanks[1].deaths = 1;
  assert.deepEqual(rankPlayers(w).map((t) => t.index), [1, 0]);
});

test('rank: full tie falls back to seat order, stably', () => {
  const w = world(4);
  const order = rankPlayers(w).map((t) => t.index);
  assert.deepEqual(order, [0, 1, 2, 3]);
  // repeated calls must not shuffle
  assert.deepEqual(rankPlayers(w).map((t) => t.index), order);
});

test('rank: does not mutate the tank array', () => {
  const w = world(3);
  w.tanks[0].score = 9;
  const before = w.tanks.map((t) => t.index);
  rankPlayers(w);
  assert.deepEqual(w.tanks.map((t) => t.index), before);
});

test('flow: roundOver -> matchOver once someone reaches the target', () => {
  const w = world(2);
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120); // clear countdown
  assert.equal(w.state, 'playing');
  w.tanks[0].score = 3;   // target is 3
  w.tanks[1].alive = false;
  stepWorld(w, 1 / 120);
  assert.equal(w.state, 'roundOver');
  // run out the round-over delay
  for (let i = 0; i < 120 * 4; i++) stepWorld(w, 1 / 120);
  assert.equal(w.state, 'matchOver');
  assert.equal(w.winner.index, 0);
});

test('flow: roundOver -> next round when nobody has won yet', () => {
  const w = world(2);
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120);
  w.tanks[1].alive = false;
  stepWorld(w, 1 / 120);
  assert.equal(w.state, 'roundOver');
  const roundBefore = w.round;
  for (let i = 0; i < 120 * 4; i++) stepWorld(w, 1 / 120);
  assert.equal(w.state, 'countdown');
  assert.equal(w.round, roundBefore + 1);
  // fresh round must have a fresh maze and both tanks alive
  for (let i = 0; i < 120 * 4; i++) stepWorld(w, 1 / 120);
  assert.equal(w.state, 'playing');
  assert.ok(w.tanks.every((t) => t.alive));
});

test('flow: scores never go negative on a suicide', () => {
  const w = world(2);
  for (let i = 0; i < 400; i++) stepWorld(w, 1 / 120);
  w.tanks[0].score = 0;
  // simulate a self-kill through the public path
  w.tanks[0].invuln = 0;
  w.shells.push({
    id: 999, owner: w.tanks[0].id, ownerIndex: 0, color: '#fff',
    x: w.tanks[0].x, y: w.tanks[0].y, angle: 0, speed: 540, radius: 4.2,
    bouncesLeft: 0, life: 5, age: 1, kind: 'cannon', trail: [], dead: false,
  });
  for (let i = 0; i < 30; i++) stepWorld(w, 1 / 120);
  assert.ok(w.tanks[0].score >= 0);
});

test('flow: startRound keeps scores across rounds', () => {
  const w = world(2);
  w.tanks[0].score = 2;
  startRound(w, 3);
  assert.equal(w.tanks[0].score, 2);
  assert.equal(w.round, 3);
});
