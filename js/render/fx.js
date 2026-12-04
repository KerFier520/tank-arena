/* =========================================================================
 *  FX bridge: consumes world.events -> particles, screen shake, sound,
 *  floating combat text.  Keeps the simulation free of presentation code.
 * ========================================================================= */

import { EVT, spawnParticles } from '../core/world.js';
import { SFX } from './audio.js';
import { WEAPONS } from '../core/constants.js';

export function createFx() {
  return {
    floats: [],
    rings: [],
    hitFlash: 0,
    banner: null,
  };
}

export function consumeEvents(fx, world, soundOn = true) {
  for (const e of world.events) {
    switch (e.type) {
      case EVT.FIRE:
        if (soundOn) {
          if (e.kind === 'gatling') SFX.gatling();
          else SFX.cannon();
        }
        spawnParticles(world, e.x, e.y, e.kind === 'gatling' ? 3 : 6, {
          angle: e.a, spread: 0.9, speed: 170, life: 0.22, size: 2.4,
          color: '#ffd9a0', drag: 6,
        });
        fx.rings.push({ x: e.x, y: e.y, r: 2, max: e.kind === 'shotgun' ? 26 : 18, life: 0.18, age: 0, color: e.color });
        break;

      case EVT.BOUNCE:
        if (soundOn) SFX.bounce();
        spawnParticles(world, e.x, e.y, 3, {
          angle: Math.atan2(e.ny, e.nx), spread: 1.8, speed: 90, life: 0.22, size: 1.8,
          color: '#cfe3ff', drag: 5,
        });
        break;

      case EVT.EXPLODE:
      case EVT.BOOM: {
        const r = e.r ?? 40;
        if (soundOn) (r > 50 ? SFX.death() : SFX.explosion());
        fx.rings.push({ x: e.x, y: e.y, r: 4, max: r * 1.5, life: 0.34, age: 0, color: '#ffcf8a' });
        fx.hitFlash = Math.min(1, fx.hitFlash + 0.55);
        spawnParticles(world, e.x, e.y, Math.round(r * 0.55), {
          speed: r * 3.2, life: 0.55, size: 3.4, color: '#ffb545', drag: 2.2,
        });
        spawnParticles(world, e.x, e.y, Math.round(r * 0.25), {
          speed: r * 1.4, life: 0.9, size: 6, color: '#5a5f70', drag: 1.2,
        });
        break;
      }

      case EVT.DEATH:
        if (soundOn) SFX.death();
        fx.rings.push({ x: e.x, y: e.y, r: 6, max: 110, life: 0.5, age: 0, color: e.color });
        fx.hitFlash = 1;
        spawnParticles(world, e.x, e.y, 34, { speed: 320, life: 0.85, size: 4, color: e.color, drag: 1.8 });
        spawnParticles(world, e.x, e.y, 16, { speed: 150, life: 1.2, size: 7, color: '#3a3f52', drag: 1 });
        break;

      case EVT.PICKUP:
        if (e.spawn) {
          if (soundOn) SFX.ui();
        } else if (e.taken) {
          if (soundOn) SFX.pickup();
          fx.floats.push({
            x: e.x, y: e.y - 18, vy: -34, age: 0, life: 1.1,
            text: WEAPONS[e.kind]?.name ?? '', color: e.color ?? '#fff',
          });
          fx.rings.push({ x: e.x, y: e.y, r: 8, max: 44, life: 0.4, age: 0, color: e.color ?? '#fff' });
        }
        break;

      case EVT.MINE:
        if (soundOn) SFX.mineLay();
        break;

      case EVT.MINE_ARMED:
        // Tripped claymore: warn by ear as well as by eye.
        if (soundOn) SFX.mineArmed();
        fx.rings.push({ x: e.x, y: e.y, r: 6, max: 58, life: 0.45, age: 0, color: '#ff5a5a' });
        fx.floats.push({
          x: e.x, y: e.y - 22, vy: -18, age: 0, life: 0.9,
          text: '！', color: '#ff5a5a',
        });
        break;

      case EVT.RAY:
        if (soundOn) SFX.ray();
        spawnParticles(world, e.x, e.y, 26, {
          angle: e.a, spread: 0.5, speed: 420, life: 0.4, size: 3, color: '#c86bff', drag: 3,
        });
        break;

      case EVT.SHOTGUN:
        spawnParticles(world, e.x, e.y, 10, {
          angle: e.a, spread: 0.6, speed: 260, life: 0.3, size: 2.4, color: '#ff8fa3', drag: 5,
        });
        break;

      case EVT.ROUND_END:
        fx.banner = { text: e.winner >= 0 ? `玩家 ${e.winner + 1} 得分` : '平局', age: 0, life: 2.2 };
        break;

      default:
        break;
    }
  }
  world.events.length = 0;
  updateFx(fx, world);
}

export function updateFx(fx, world) {
  const dt = 1 / 60;
  fx.hitFlash = Math.max(0, fx.hitFlash - dt * 2.4);
  for (const r of fx.rings) {
    r.age += dt;
    r.r += (r.max - r.r) * Math.min(1, dt * 9);
  }
  fx.rings = fx.rings.filter((r) => r.age < r.life);
  for (const f of fx.floats) {
    f.age += dt;
    f.y += f.vy * dt;
    f.vy *= 0.94;
  }
  fx.floats = fx.floats.filter((f) => f.age < f.life);
  if (fx.banner) {
    fx.banner.age += dt;
    if (fx.banner.age > fx.banner.life) fx.banner = null;
  }
}

export function drawFx(ctx, fx, world) {
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const r of fx.rings) {
    const k = 1 - r.age / r.life;
    ctx.globalAlpha = k * 0.7;
    ctx.strokeStyle = r.color;
    ctx.lineWidth = 2 + k * 3;
    ctx.beginPath();
    ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();

  ctx.save();
  ctx.textAlign = 'center';
  ctx.font = '700 11px ui-monospace, monospace';
  for (const f of fx.floats) {
    const k = 1 - f.age / f.life;
    ctx.globalAlpha = Math.min(1, k * 2.2);
    ctx.fillStyle = f.color;
    ctx.shadowColor = f.color;
    ctx.shadowBlur = 8;
    ctx.fillText(f.text, f.x, f.y);
  }
  ctx.restore();
}
