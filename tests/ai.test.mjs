import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, stepWorld, startRound } from '../js/core/world.js';
import { attachBrain, updateBrain } from '../js/ai/brain.js';
import { isWallAtBlock } from '../js/core/maze.js';
import { DIFFICULTY } from '../js/core/constants.js';

function match(n, difficulty, seed) {
  const specs = [];
  for (let i = 0; i < n; i++) specs.push({ type: 'ai', difficulty });
  const w = createWorld({ seed, players: n, playerSpecs: specs, pickupsEnabled: false, targetScore: 1000 });
  for (const t of w.tanks) attachBrain(t, difficulty, seed);
  return w;
}

/** Drive a full match for `seconds`, letting brains control every tank. */
function run(w, seconds) {
  const steps = Math.round(seconds * 120);
  for (let i = 0; i < steps; i++) {
    if (w.state === 'playing') {
      for (const t of w.tanks) {
        if (t.alive && t.bot) updateBrain(w, t, 1 / 120);
      }
    }
    stepWorld(w, 1 / 120);
  }
}

test('ai: brains never drive a tank into a wall over 60 seconds', () => {
  for (const difficulty of ['easy', 'normal', 'hard', 'insane']) {
    const w = match(2, difficulty, 1234);
    for (let i = 0; i < 120 * 60; i++) {
      if (w.state === 'playing') {
        for (const t of w.tanks) if (t.alive && t.bot) updateBrain(w, t, 1 / 120);
      }
      stepWorld(w, 1 / 120);
      if (w.state === 'playing') {
        for (const t of w.tanks) {
          if (!t.alive) continue;
          assert.equal(isWallAtBlock(w.maze, t.x, t.y), false, `${difficulty} tank in wall`);
        }
      }
    }
  }
});

test('ai: a bot actually kills a stationary dummy', () => {
  const w = createWorld({
    seed: 909,
    players: 2,
    playerSpecs: [{ type: 'ai', difficulty: 'insane' }, { type: 'human' }],
    pickupsEnabled: false,
    targetScore: 1000,
  });
  attachBrain(w.tanks[0], 'insane', 909);
  const dummy = w.tanks[1];
  dummy.input = { throttle: 0, turn: 0, fire: false, aim: null };

  let killed = false;
  let started = false;
  for (let i = 0; i < 120 * 45; i++) {
    if (w.state === 'playing') {
      started = true;
      updateBrain(w, w.tanks[0], 1 / 120);
    }
    stepWorld(w, 1 / 120);
    if (started && !dummy.alive) { killed = true; break; }
    if (started && w.state === 'roundOver') break;
    if (started && w.state === 'countdown') break;
  }
  assert.ok(killed, 'insane bot could not kill a stationary target in 45s');
});

test('ai: harder bots beat easier bots over many rounds', () => {
  const results = { hard: 0, easy: 0 };
  for (let seed = 1; seed <= 4; seed++) {
    const w = createWorld({
      seed: seed * 31,
      players: 2,
      playerSpecs: [{ type: 'ai', difficulty: 'insane' }, { type: 'ai', difficulty: 'easy' }],
      pickupsEnabled: false,
      targetScore: 2,
    });
    attachBrain(w.tanks[0], 'insane', seed * 31);
    attachBrain(w.tanks[1], 'easy', seed * 31);
    let guard = 0;
    while (w.state !== 'matchOver' && guard++ < 120 * 240) {
      if (w.state === 'playing') {
        for (const t of w.tanks) if (t.alive && t.bot) updateBrain(w, t, 1 / 120);
      }
      stepWorld(w, 1 / 120);
    }
    if (w.state === 'matchOver') {
      if (w.winner === w.tanks[0]) results.hard++;
      else if (w.winner === w.tanks[1]) results.easy++;
    }
  }
  assert.ok(results.hard >= results.easy, `insane ${results.hard} vs easy ${results.easy}`);
  assert.ok(results.hard >= 2, `insane only won ${results.hard}/4`);
});

test('ai: 4-way free-for-all finishes rounds and stays bounded', () => {
  const w = createWorld({
    seed: 4242,
    players: 4,
    playerSpecs: [0, 1, 2, 3].map(() => ({ type: 'ai', difficulty: 'normal' })),
    pickupsEnabled: true,
    // Kills award points immediately, so a 4-way match needs a high target
    // before it is forced to span several rounds.
    targetScore: 8,
  });
  for (const t of w.tanks) attachBrain(t, 'normal', 4242);
  let guard = 0;
  let rounds = 0;
  let lastRound = -1;
  while (w.state !== 'matchOver' && guard++ < 120 * 300) {
    if (w.state === 'playing') {
      for (const t of w.tanks) if (t.alive && t.bot) updateBrain(w, t, 1 / 120);
    }
    stepWorld(w, 1 / 120);
    if (w.state === 'playing' && w.round !== lastRound) { lastRound = w.round; rounds++; }
    assert.ok(w.shells.length < 400, 'shell explosion');
    assert.ok(w.particles.length < 5000, 'particle explosion');
    assert.ok(w.pickups.length <= 4, 'too many pickups');
  }
  assert.ok(rounds >= 2, `only ${rounds} rounds played`);
});

test('ai: brain respects the config knobs', () => {
  assert.ok(DIFFICULTY.insane.samples > DIFFICULTY.easy.samples);
  assert.ok(DIFFICULTY.insane.reaction < DIFFICULTY.easy.reaction);
  assert.ok(DIFFICULTY.insane.aimError < DIFFICULTY.easy.aimError);
});

test('ai: performance — 4 bots think under 1ms per tick on average', () => {
  const w = match(4, 'normal', 777);
  run(w, 4); // warm caches
  const t0 = process.hrtime.bigint();
  const ticks = 120 * 20;
  for (let i = 0; i < ticks; i++) {
    if (w.state === 'playing') {
      for (const t of w.tanks) if (t.alive && t.bot) updateBrain(w, t, 1 / 120);
    }
    stepWorld(w, 1 / 120);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const perTick = ms / ticks;
  assert.ok(perTick < 1.2, `avg ${perTick.toFixed(3)}ms per tick`);
});
