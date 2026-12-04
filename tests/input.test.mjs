import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInput, sampleInputs, KEYMAPS, SEAT_KEYS } from '../js/ui/input.js';

function fakeWorld(n = 4) {
  return {
    tanks: Array.from({ length: n }, (_, i) => ({
      index: i,
      isAI: false,
      input: { throttle: 0, turn: 0, fire: false, aim: null, aimAbsolute: false },
    })),
  };
}

const press = (keys) => {
  const input = createInput();
  input.keys = new Set(keys);
  return input;
};

test('input: each of the four keyboard seats drives exactly its own tank', () => {
  const cases = [
    { keys: ['KeyW'], seat: 0, throttle: 1 },
    { keys: ['KeyS'], seat: 0, throttle: -1 },
    { keys: ['ArrowUp'], seat: 1, throttle: 1 },
    { keys: ['ArrowDown'], seat: 1, throttle: -1 },
    { keys: ['KeyY'], seat: 2, throttle: 1 },
    { keys: ['KeyH'], seat: 2, throttle: -1 },
    { keys: ['Numpad8'], seat: 3, throttle: 1 },
    { keys: ['Numpad5'], seat: 3, throttle: -1 },
  ];
  for (const c of cases) {
    const w = fakeWorld(4);
    sampleInputs(press(c.keys), w, {});
    const throttles = w.tanks.map((t) => t.input.throttle);
    assert.equal(throttles[c.seat], c.throttle, `${c.keys[0]} wrong seat throttle`);
    for (let i = 0; i < 4; i++) {
      if (i !== c.seat) assert.equal(throttles[i], 0, `${c.keys[0]} leaked into seat ${i}`);
    }
  }
});

test('input: turning keys are per-seat and never cross-wired', () => {
  const cases = [
    { keys: ['KeyD'], seat: 0, turn: 1 },
    { keys: ['KeyA'], seat: 0, turn: -1 },
    { keys: ['ArrowRight'], seat: 1, turn: 1 },
    { keys: ['ArrowLeft'], seat: 1, turn: -1 },
    { keys: ['KeyJ'], seat: 2, turn: 1 },
    { keys: ['KeyG'], seat: 2, turn: -1 },
    { keys: ['Numpad6'], seat: 3, turn: 1 },
    { keys: ['Numpad4'], seat: 3, turn: -1 },
  ];
  for (const c of cases) {
    const w = fakeWorld(4);
    sampleInputs(press(c.keys), w, {});
    assert.equal(w.tanks[c.seat].input.turn, c.turn, `${c.keys[0]} turn`);
    for (let i = 0; i < 4; i++) {
      if (i !== c.seat) assert.equal(w.tanks[i].input.turn, 0, `${c.keys[0]} leaked turn`);
    }
  }
});

test('input: fire keys map to the right seat', () => {
  const cases = [
    { keys: ['KeyF'], seat: 0 },
    { keys: ['KeyM'], seat: 1 },
    { keys: ['KeyT'], seat: 2 },
    { keys: ['Numpad0'], seat: 3 },
  ];
  for (const c of cases) {
    const w = fakeWorld(4);
    sampleInputs(press(c.keys), w, {});
    assert.equal(w.tanks[c.seat].input.fire, true, `${c.keys[0]} should fire seat ${c.seat}`);
    for (let i = 0; i < 4; i++) {
      if (i !== c.seat) assert.equal(w.tanks[i].input.fire, false, `${c.keys[0]} fired seat ${i}`);
    }
  }
});

test('input: online local seat accepts WASD and arrows regardless of seat index', () => {
  for (const localSeat of [0, 1, 2, 3]) {
    for (const key of ['KeyW', 'ArrowUp']) {
      // a 4-player online room, so every seat index exists
      const w = fakeWorld(4);
      sampleInputs(press([key]), w, { localSeat });
      assert.equal(w.tanks[localSeat].input.throttle, 1, `seat ${localSeat} ignored ${key}`);
      for (let i = 0; i < 4; i++) {
        if (i !== localSeat) {
   assert.equal(w.tanks[i].input.throttle, 0, `seat ${localSeat} leaked ${key} into ${i}`);
 }
      }
    }
  }
});

test('input: no AI tank ever receives human input', () => {
  const w = fakeWorld(4);
  w.tanks[1].isAI = true;
  sampleInputs(press(['ArrowUp', 'KeyM']), w, {});
  assert.equal(w.tanks[1].input.throttle, 0);
  assert.equal(w.tanks[1].input.fire, false);
});

test('input: keymap table covers four distinct seats', () => {
  assert.deepEqual(SEAT_KEYS, ['p1', 'p2', 'p3', 'p4']);
  const allFire = SEAT_KEYS.map((k) => KEYMAPS[k].fire);
  assert.equal(new Set(allFire).size, 4, 'fire keys must be unique');
  const allUp = SEAT_KEYS.map((k) => KEYMAPS[k].up);
  assert.equal(new Set(allUp).size, 4, 'up keys must be unique');
});

test('input: releasing every key drops all input', () => {
  const w = fakeWorld(4);
  const input = createInput();
  input.keys = new Set(['KeyW', 'KeyF', 'ArrowUp', 'KeyM']);
  sampleInputs(input, w, {});
  assert.equal(w.tanks[0].input.throttle, 1);

  input.keys.clear();
  sampleInputs(input, w, {});
  for (const t of w.tanks) {
    assert.equal(t.input.throttle, 0);
    assert.equal(t.input.turn, 0);
    assert.equal(t.input.fire, false);
  }
});

/* ---------------------------------------------------------------------- */
/*  Mouse scheme                                                          */
/* ---------------------------------------------------------------------- */
test('input: mouse seat aims the turret at the cursor', () => {
  const w = fakeWorld(2);
  w.tanks[0].x = 400;
  w.tanks[0].y = 300;
  const input = createInput();
  input.mouse.inside = true;
  input.mouse.wx = 600;   // straight to the right
  input.mouse.wy = 300;
  sampleInputs(input, w, { mouseSeat: 0 });
  assert.equal(w.tanks[0].input.aimAbsolute, true);
  assert.ok(Math.abs(w.tanks[0].input.aim - 0) < 1e-9, 'should aim +X');

  input.mouse.wy = 100;   // up and to the right
  sampleInputs(input, w, { mouseSeat: 0 });
  assert.ok(w.tanks[0].input.aim < 0, 'screen-up is a negative angle');
});

test('input: left mouse button fires only the mouse seat', () => {
  const w = fakeWorld(2);
  const input = createInput();
  input.mouse.inside = true;
  input.mouse.wx = 500;
  input.mouse.wy = 500;
  input.mouse.down = true;
  sampleInputs(input, w, { mouseSeat: 1 });
  assert.equal(w.tanks[1].input.fire, true);
  assert.equal(w.tanks[0].input.fire, false);
});

test('input: keyboard still works while the mouse seat is active', () => {
  const w = fakeWorld(2);
  const input = createInput();
  input.keys = new Set(['KeyW']);
  input.mouse.inside = true;
  input.mouse.wx = 10;
  input.mouse.wy = 10;
  sampleInputs(input, w, { mouseSeat: 0 });
  assert.equal(w.tanks[0].input.throttle, 1, 'WASD must still drive the hull');
});

test('input: mouse outside the canvas does not hijack aim', () => {
  const w = fakeWorld(2);
  const input = createInput();
  input.mouse.inside = false;
  input.mouse.wx = 999;
  input.mouse.wy = 999;
  sampleInputs(input, w, { mouseSeat: 0 });
  assert.equal(w.tanks[0].input.aimAbsolute, false);
  assert.equal(w.tanks[0].input.aim, null);
});

test('input: with mouse control off, clicking never fires', () => {
  const w = fakeWorld(2);
  const input = createInput();
  input.mouse.inside = true;
  input.mouse.down = true;
  input.mouse.wx = 100;
  input.mouse.wy = 100;
  sampleInputs(input, w, { mouseSeat: -1 });
  for (const t of w.tanks) assert.equal(t.input.fire, false);
});
