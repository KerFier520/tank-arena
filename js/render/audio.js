/* =========================================================================
 *  Audio — everything is synthesised with WebAudio, zero assets.
 *
 *  TheAudio must be unlocked by a user gesture (browsers require it), so the
 *  UI calls unlock() from the first click/keypress.
 * ========================================================================= */

let ctx = null;
let master = null;
let muted = false;
let musicGain = null;
let musicTimer = null;

export function initAudio() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx = new AC();
  master = ctx.createGain();
  master.gain.value = 0.55;
  master.connect(ctx.destination);
  musicGain = ctx.createGain();
  musicGain.gain.value = 0.0;
  musicGain.connect(master);
  return ctx;
}

export function unlockAudio() {
  initAudio();
  if (ctx && ctx.state === 'suspended') ctx.resume();
}

export function setMuted(value) {
  muted = value;
  if (master && ctx) master.gain.setTargetAtTime(value ? 0 : 0.55, ctx.currentTime, 0.05);
}
export function isMuted() {
  return muted;
}

/* ---- primitives ------------------------------------------------------- */
function tone({ freq = 220, to = null, dur = 0.12, type = 'square', gain = 0.2, attack = 0.004, curve = 'exp' }) {
  if (!ctx || muted) return;
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  if (to !== null) {
    if (curve === 'exp') osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), now + dur);
    else osc.frequency.linearRampToValueAtTime(Math.max(1, to), now + dur);
  }
  g.gain.setValueAtTime(0.0001, now);
  g.gain.exponentialRampToValueAtTime(gain, now + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  osc.connect(g).connect(master);
  osc.start(now);
  osc.stop(now + dur + 0.02);
}

function noise({ dur = 0.2, gain = 0.2, filter = 1200, q = 1, type = 'lowpass', sweep = null }) {
  if (!ctx || muted) return;
  const now = ctx.currentTime;
  const len = Math.floor(ctx.sampleRate * dur);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const biquad = ctx.createBiquadFilter();
  biquad.type = type;
  biquad.frequency.setValueAtTime(filter, now);
  if (sweep) biquad.frequency.exponentialRampToValueAtTime(Math.max(60, sweep), now + dur);
  biquad.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, now);
  g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  src.connect(biquad).connect(g).connect(master);
  src.start(now);
}

/* ---- sfx -------------------------------------------------------------- */
export const SFX = {
  cannon() {
    tone({ freq: 320, to: 90, dur: 0.11, type: 'square', gain: 0.16 });
    noise({ dur: 0.09, gain: 0.13, filter: 2400, sweep: 500 });
  },
  gatling() {
    tone({ freq: 520, to: 240, dur: 0.045, type: 'square', gain: 0.075 });
    noise({ dur: 0.04, gain: 0.06, filter: 3000 });
  },
  bounce() {
    tone({ freq: 900, to: 1500, dur: 0.05, type: 'triangle', gain: 0.045 });
  },
  explosion() {
    noise({ dur: 0.42, gain: 0.30, filter: 900, sweep: 90 });
    tone({ freq: 120, to: 40, dur: 0.35, type: 'sawtooth', gain: 0.10 });
  },
  death() {
    noise({ dur: 0.7, gain: 0.34, filter: 700, sweep: 60 });
    tone({ freq: 220, to: 55, dur: 0.55, type: 'square', gain: 0.10 });
  },
  pickup() {
    tone({ freq: 660, dur: 0.07, type: 'sine', gain: 0.14 });
    setTimeout(() => tone({ freq: 990, dur: 0.09, type: 'sine', gain: 0.12 }), 70);
  },
  shield() {
    tone({ freq: 300, to: 700, dur: 0.18, type: 'sine', gain: 0.14 });
  },
  ray() {
    tone({ freq: 90, to: 1400, dur: 0.5, type: 'sawtooth', gain: 0.15 });
    noise({ dur: 0.5, gain: 0.12, filter: 4000, sweep: 400 });
  },
  ui() {
    tone({ freq: 440, dur: 0.04, type: 'square', gain: 0.05 });
  },
  /** Claymore tripped: an accelerating beep so you know to run. */
  mineArmed() {
    for (let i = 0; i < 5; i++) {
      // beeps bunch up towards the blast
      const delay = i * i * 34;
      setTimeout(() => tone({ freq: 1100 + i * 140, dur: 0.05, type: 'square', gain: 0.10 }), delay);
    }
  },
  mineLay() {
    tone({ freq: 240, to: 420, dur: 0.07, type: 'triangle', gain: 0.08 });
  },
  countdown(step) {
    tone({ freq: step === 0 ? 880 : 520, dur: 0.12, type: 'square', gain: 0.12 });
  },
  win() {
    [523, 659, 784, 1046].forEach((f, i) =>
      setTimeout(() => tone({ freq: f, dur: 0.16, type: 'triangle', gain: 0.13 }), i * 110)
    );
  },
};

/* ---- ambient loop ----------------------------------------------------- */
export function startMusic() {
  initAudio();
  if (!ctx || musicTimer) return;
  musicGain.gain.setTargetAtTime(0.0, ctx.currentTime, 1);
  musicGain.gain.setTargetAtTime(0.045, ctx.currentTime + 1.5, 2.5);

  let step = 0;
  const root = 55; // A1
  musicTimer = setInterval(() => {
    if (!ctx || muted) return;
    const seq = [1, 1.5, 1.2, 1.8, 1.35, 1.6, 1.1, 1.45];
    const f = root * seq[step % seq.length] * (step % 16 === 15 ? 2 : 1);
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = f;
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.6, now + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 1.5);
    osc.connect(g).connect(musicGain);
    osc.start(now);
    osc.stop(now + 1.6);
    step++;
  }, 620);
}

export function stopMusic() {
  if (musicTimer) clearInterval(musicTimer);
  musicTimer = null;
  if (musicGain && ctx) musicGain.gain.setTargetAtTime(0, ctx.currentTime, 0.2);
}
