/* =========================================================================
 *  Renderer — Canvas 2D, DPR aware, arena fit, camera shake.
 *
 *  Visual language: dark industrial floor, bevelled steel walls with a rim
 *  light in the theme accent, chunky toy tanks, glow on everything that can
 *  kill you.  No external assets: every shape is drawn, every sound is
 *  synthesised (see audio.js).
 * ========================================================================= */

import { WORLD, TANK, WEAPONS, MINE } from '../core/constants.js';
import { TAU, clamp01 } from '../core/math.js';

export const VIEW = {
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  dpr: 1,
  width: 0,
  height: 0,
};

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false });
  const renderer = {
    canvas,
    ctx,
    dpr: 1,
    w: 0,
    h: 0,
    shakeX: 0,
    shakeY: 0,
    time: 0,
    /** cached offscreen layer with the static maze baked in */
    floorLayer: null,
    floorKey: '',
    vignette: null,
    quality: 1,
  };
  return renderer;
}

export function resizeRenderer(renderer) {
  const canvas = renderer.canvas;
  const parent = canvas.parentElement ?? document.body;
  const rect = parent.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(320, Math.floor(rect.width));
  const h = Math.max(240, Math.floor(rect.height));
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  renderer.dpr = dpr;
  renderer.w = w;
  renderer.h = h;

  // fit the 1280x640 arena into the viewport, letterboxed
  const pad = 14;
  const scale = Math.min((w - pad * 2) / WORLD.width, (h - pad * 2) / WORLD.height);
  VIEW.scale = scale;
  VIEW.width = w;
  VIEW.height = h;
  VIEW.dpr = dpr;
  VIEW.offsetX = (w - WORLD.width * scale) / 2;
  VIEW.offsetY = (h - WORLD.height * scale) / 2;
  renderer.floorKey = '';
}

function toScreen(x, y) {
  return {
    x: VIEW.offsetX + x * VIEW.scale,
    y: VIEW.offsetY + y * VIEW.scale,
  };
}

/* ---------------------------------------------------------------------- */
/*  Static maze layer                                                     */
/* ---------------------------------------------------------------------- */
function buildFloorLayer(renderer, world) {
  const { maze, theme } = world;
  const key = `${maze.seed}|${theme.id}|${renderer.w}x${renderer.h}|${VIEW.scale.toFixed(3)}`;
  if (renderer.floorKey === key && renderer.floorLayer) return renderer.floorLayer;

  const scale = VIEW.scale * renderer.dpr;
  const cw = Math.ceil(WORLD.width * scale);
  const ch = Math.ceil(WORLD.height * scale);
  const layer = document.createElement('canvas');
  layer.width = cw;
  layer.height = ch;
  const g = layer.getContext('2d');
  g.scale(scale, scale);

  /* ---- floor ---------------------------------------------------------- */
  g.fillStyle = theme.floor;
  g.fillRect(0, 0, WORLD.width, WORLD.height);

  const B = maze.block;
  // subtle checkerboard so motion reads clearly at speed
  for (let y = 0; y < maze.h; y++) {
    for (let x = 0; x < maze.w; x++) {
      if (maze.grid[y * maze.w + x]) continue;
      if ((x + y) % 2 === 0) {
        g.fillStyle = theme.floorAlt;
        g.fillRect(x * B, y * B, B, B);
      }
    }
  }

  // grid lines
  g.strokeStyle = 'rgba(255,255,255,0.022)';
  g.lineWidth = 1;
  g.beginPath();
  for (let x = 0; x <= WORLD.width; x += B) {
    g.moveTo(x, 0);
    g.lineTo(x, WORLD.height);
  }
  for (let y = 0; y <= WORLD.height; y += B) {
    g.moveTo(0, y);
    g.lineTo(WORLD.width, y);
  }
  g.stroke();

  /* ---- walls ---------------------------------------------------------- */
  for (const r of maze.rects) {
    // shadow
    g.fillStyle = 'rgba(0,0,0,0.45)';
    g.fillRect(r.x + 3, r.y + 3, r.w, r.h);

    // body with a vertical gradient so walls feel like extruded blocks
    const grad = g.createLinearGradient(r.x, r.y, r.x, r.y + r.h);
    grad.addColorStop(0, theme.wallTop);
    grad.addColorStop(0.55, theme.wall);
    grad.addColorStop(1, theme.wallTop);
    g.fillStyle = grad;
    g.fillRect(r.x, r.y, r.w, r.h);

    // bevel highlight (top/left) and shade (bottom/right)
    g.fillStyle = 'rgba(255,255,255,0.13)';
    g.fillRect(r.x, r.y, r.w, 1.5);
    g.fillRect(r.x, r.y, 1.5, r.h);
    g.fillStyle = 'rgba(0,0,0,0.40)';
    g.fillRect(r.x, r.y + r.h - 2, r.w, 2);
    g.fillRect(r.x + r.w - 2, r.y, 2, r.h);

    // inner accent rim
    g.strokeStyle = theme.wallEdge;
    g.globalAlpha = 0.30;
    g.lineWidth = 1;
    g.strokeRect(r.x + 3.5, r.y + 3.5, r.w - 7, r.h - 7);
    g.globalAlpha = 1;

    // rivets on long walls
    if (r.w >= 60) {
      g.fillStyle = 'rgba(255,255,255,0.10)';
      for (let x = r.x + 10; x < r.x + r.w - 6; x += 18) {
        g.beginPath();
        g.arc(x, r.y + 6, 1.3, 0, TAU);
        g.fill();
      }
    }
  }

  // arena border glow
  g.strokeStyle = theme.accent;
  g.globalAlpha = 0.5;
  g.lineWidth = 3;
  g.strokeRect(1.5, 1.5, WORLD.width - 3, WORLD.height - 3);
  g.globalAlpha = 1;

  renderer.floorLayer = layer;
  renderer.floorKey = key;
  return layer;
}

/* ---------------------------------------------------------------------- */
/*  Frame                                                                 */
/* ---------------------------------------------------------------------- */
export function drawFrame(renderer, world, dt, uiState = {}) {
  const { ctx } = renderer;
  renderer.time += dt;

  // camera shake
  const shake = world.shake ?? 0;
  renderer.shakeX = (Math.random() - 0.5) * shake * 2.4;
  renderer.shakeY = (Math.random() - 0.5) * shake * 2.4;

  ctx.save();
  ctx.scale(renderer.dpr, renderer.dpr);
  ctx.fillStyle = '#07080c';
  ctx.fillRect(0, 0, renderer.w, renderer.h);

  const floor = buildFloorLayer(renderer, world);
  ctx.save();
  ctx.translate(VIEW.offsetX + renderer.shakeX, VIEW.offsetY + renderer.shakeY);
  ctx.scale(VIEW.scale, VIEW.scale);

  // static layer (drawn at its own resolution; scale map keeps it crisp)
  ctx.drawImage(floor, 0, 0, WORLD.width, WORLD.height);

  drawFloorFx(ctx, world, renderer.time);
  drawPickups(ctx, world, renderer.time);
  drawMines(ctx, world, renderer.time);
  drawShells(ctx, world, renderer.time);
  drawTanks(ctx, world, renderer.time);
  drawBeams(ctx, world, renderer.time);
  drawParticles(ctx, world);
  if (uiState.laserSight) drawLaserSight(ctx, world, uiState.laserSight);

  ctx.restore();

  drawArenaVignette(ctx, renderer);
  ctx.restore();
}

/* ---------------------------------------------------------------------- */
/*  Floor fx: drifting dust motes + theme glow                            */
/* ---------------------------------------------------------------------- */
function drawFloorFx(ctx, world, t) {
  const theme = world.theme;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 26; i++) {
    const seed = i * 127.1;
    const x = ((seed * 13.7 + t * (6 + (i % 5) * 3)) % (WORLD.width + 40)) - 20;
    const y = ((seed * 7.3 + Math.sin(t * 0.4 + i) * 30 + i * 27) % (WORLD.height + 40)) - 20;
    ctx.fillStyle = theme.fog;
    ctx.beginPath();
    ctx.arc(x, y, 10 + (i % 3) * 6, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

/* ---------------------------------------------------------------------- */
/*  Pickups                                                               */
/* ---------------------------------------------------------------------- */
function drawPickups(ctx, world, t) {
  for (const p of world.pickups) {
    const weapon = WEAPONS[p.kind];
    const bob = Math.sin(p.bob) * 3;
    const pulse = 1 + Math.sin(t * 3 + p.bob) * 0.06;
    const fade = p.life - p.age < 3 ? 0.35 + 0.65 * Math.abs(Math.sin(t * 8)) : 1;

    ctx.save();
    ctx.globalAlpha = fade;
    ctx.translate(p.x, p.y + bob);
    ctx.scale(pulse, pulse);

    // glow pad
    const grad = ctx.createRadialGradient(0, 0, 2, 0, 0, 30);
    grad.addColorStop(0, hexA(weapon.color, 0.4));
    grad.addColorStop(1, hexA(weapon.color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 30, 0, TAU);
    ctx.fill();

    // crate diamond
    ctx.rotate(t * 0.6);
    ctx.fillStyle = 'rgba(10,12,18,0.92)';
    ctx.strokeStyle = weapon.color;
    ctx.lineWidth = 2;
    roundRect(ctx, -12, -12, 24, 24, 5);
    ctx.fill();
    ctx.stroke();
    ctx.rotate(-t * 0.6);

    drawWeaponGlyph(ctx, weapon, 0, 0, 13);
    ctx.restore();
  }
}

export function drawWeaponGlyph(ctx, weapon, x, y, size) {
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = weapon.color;
  ctx.fillStyle = weapon.color;
  ctx.lineWidth = Math.max(1.6, size * 0.14);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const s = size / 13;
  ctx.scale(s, s);

  switch (weapon.icon) {
    case 'laser': // crosshair with a beam
      ctx.beginPath();
      ctx.arc(0, 0, 5.5, 0, TAU);
      ctx.moveTo(-9, 0); ctx.lineTo(-6, 0);
      ctx.moveTo(9, 0); ctx.lineTo(6, 0);
      ctx.moveTo(0, -9); ctx.lineTo(0, -6);
      ctx.moveTo(0, 9); ctx.lineTo(0, 6);
      ctx.stroke();
      break;
    case 'deathray': // three parallel beams
      for (let i = -1; i <= 1; i++) {
        ctx.beginPath();
        ctx.moveTo(i * 4, -8);
        ctx.lineTo(i * 4, 8);
        ctx.stroke();
      }
      break;
    case 'gatling': // barrel cluster
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * TAU;
        ctx.beginPath();
        ctx.arc(Math.cos(a) * 4, Math.sin(a) * 4, 1.7, 0, TAU);
        ctx.stroke();
      }
      break;
    case 'frag': // bursting star
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 3, Math.sin(a) * 3);
        ctx.lineTo(Math.cos(a) * 9, Math.sin(a) * 9);
        ctx.stroke();
      }
      break;
    case 'homing': // target with an arrow
      ctx.beginPath();
      ctx.arc(0, 1, 6, 0, TAU);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -9); ctx.lineTo(0, -3);
      ctx.moveTo(-3, -6); ctx.lineTo(0, -9); ctx.lineTo(3, -6);
      ctx.stroke();
      break;
    case 'rc': // remote control zigzag
      ctx.beginPath();
      ctx.moveTo(-8, 5);
      ctx.lineTo(-3, -2);
      ctx.lineTo(2, 3);
      ctx.lineTo(8, -6);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, 9, 0, TAU);
      ctx.globalAlpha = 0.4;
      ctx.stroke();
      break;
    case 'mine':
      ctx.beginPath();
      ctx.arc(0, 0, 6, 0, TAU);
      ctx.fill();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * TAU;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 7, Math.sin(a) * 7);
        ctx.lineTo(Math.cos(a) * 10, Math.sin(a) * 10);
        ctx.stroke();
      }
      break;
    case 'shotgun':
      for (const a of [-0.4, 0, 0.4]) {
        ctx.beginPath();
        ctx.moveTo(0, 6);
        ctx.lineTo(Math.sin(a) * 15, 6 - Math.cos(a) * 15);
        ctx.stroke();
      }
      break;
    case 'shield':
      ctx.beginPath();
      ctx.moveTo(0, -9);
      ctx.lineTo(7.5, -5);
      ctx.lineTo(7.5, 3);
      ctx.lineTo(0, 9);
      ctx.lineTo(-7.5, 3);
      ctx.lineTo(-7.5, -5);
      ctx.closePath();
      ctx.stroke();
      break;
    default: // cannon
      ctx.beginPath();
      ctx.moveTo(0, 5);
      ctx.lineTo(0, -5);
      ctx.moveTo(-4, 1);
      ctx.lineTo(0, -5);
      ctx.lineTo(4, 1);
      ctx.stroke();
  }
  ctx.restore();
}

/* ---------------------------------------------------------------------- */
/*  Mines                                                                 */
/* ---------------------------------------------------------------------- */
function drawMines(ctx, world, t) {
  for (const m of world.mines) {
    const armed = m.arm <= 0;
    const tripped = m.fuse !== undefined;
    ctx.save();
    ctx.translate(m.x, m.y);

    if (tripped) {
      /* Counting down. The player has MINE.fuse seconds to get clear, so the
         warning has to be unmissable: an accelerating beep-blink plus a
         shrinking ring that shows exactly how long is left. */
      const progress = 1 - m.fuse / MINE.fuse;         // 0 -> 1
      const rate = 9 + progress * 26;                   // speeds up
      const blink = 0.5 + 0.5 * Math.sin(t * rate);

      // danger radius preview
      ctx.strokeStyle = `rgba(255,90,90,${0.18 + blink * 0.22})`;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 6]);
      ctx.lineDashOffset = -t * 30;
      ctx.beginPath();
      ctx.arc(0, 0, MINE.blastR, 0, TAU);
      ctx.stroke();
      ctx.setLineDash([]);

      // fuse ring: sweeps shut as the timer runs out
      ctx.strokeStyle = '#ff5a5a';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, 14, -Math.PI / 2, -Math.PI / 2 + TAU * (1 - progress));
      ctx.stroke();

      ctx.globalCompositeOperation = 'lighter';
      const g = ctx.createRadialGradient(0, 0, 1, 0, 0, 22);
      g.addColorStop(0, `rgba(255,120,90,${0.55 * blink})`);
      g.addColorStop(1, 'rgba(255,120,90,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, 22, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = 'source-over';

      ctx.fillStyle = `rgba(255,${Math.round(90 + blink * 120)},90,1)`;
      ctx.beginPath();
      ctx.arc(0, 0, 4.6, 0, TAU);
      ctx.fill();
    } else {
      const blink = armed ? 0.55 + 0.45 * Math.sin(t * 6 + m.age) : 0.3;
      ctx.fillStyle = `rgba(255,90,90,${blink * 0.9})`;
      ctx.beginPath();
      ctx.arc(0, 0, 3.2, 0, TAU);
      ctx.fill();
    }

    ctx.strokeStyle = tripped ? 'rgba(255,170,170,0.65)' : 'rgba(200,210,230,0.35)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(0, 0, 8, 0, TAU);
    ctx.stroke();

    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU + m.age * 0.5;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * 8, Math.sin(a) * 8);
      ctx.lineTo(Math.cos(a) * 11, Math.sin(a) * 11);
      ctx.stroke();
    }
    ctx.restore();
  }
}

/* ---------------------------------------------------------------------- */
/*  Shells                                                                */
/* ---------------------------------------------------------------------- */
function drawShells(ctx, world, t) {
  for (const s of world.shells) {
    ctx.save();
    // trail
    if (s.trail.length >= 4) {
      ctx.beginPath();
      ctx.moveTo(s.trail[0], s.trail[1]);
      for (let i = 2; i < s.trail.length; i += 2) ctx.lineTo(s.trail[i], s.trail[i + 1]);
      ctx.lineTo(s.x, s.y);
      ctx.strokeStyle = hexA(s.color, 0.30);
      ctx.lineWidth = s.radius * 1.5;
      ctx.lineCap = 'round';
      ctx.stroke();
    }

    const r = s.radius;
    // glow
    const grad = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, r * 4.2);
    grad.addColorStop(0, hexA(s.color, 0.95));
    grad.addColorStop(0.45, hexA(s.color, 0.35));
    grad.addColorStop(1, hexA(s.color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(s.x, s.y, r * 4.2, 0, TAU);
    ctx.fill();

    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(s.x, s.y, r * 0.85, 0, TAU);
    ctx.fill();

    if (s.kind === 'homing' || s.kind === 'rc') {
      ctx.strokeStyle = hexA(s.color, 0.9);
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(s.x, s.y, r + 3 + Math.sin(t * 12) * 1.2, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();
  }
}

/* ---------------------------------------------------------------------- */
/*  Tanks                                                                 */
/* ---------------------------------------------------------------------- */
function drawTanks(ctx, world, t) {
  for (const tank of world.tanks) {
    if (!tank.alive) continue;
    const { x, y, angle, turret, color } = tank;

    ctx.save();
    ctx.translate(x, y);

    // spawn shield ring
    if (tank.invuln > 0) {
      const a = 0.25 + 0.3 * Math.sin(t * 14);
      ctx.strokeStyle = hexA(color.light, a + 0.25);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, TANK.radius + 8 + Math.sin(t * 6) * 1.5, 0, TAU);
      ctx.stroke();
    }
    if (tank.shield > 0) {
      ctx.strokeStyle = hexA('#7ce8ff', 0.55 + 0.25 * Math.sin(t * 7));
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(0, 0, TANK.radius + 6, 0, TAU);
      ctx.stroke();
      ctx.fillStyle = hexA('#7ce8ff', 0.08);
      ctx.fill();
    }

    // ground shadow
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.beginPath();
    ctx.ellipse(2, 3, TANK.radius * 1.05, TANK.radius * 0.95, 0, 0, TAU);
    ctx.fill();

    ctx.rotate(angle);

    /* ---- treads ---------------------------------------------------- */
    const treadW = 5.2;
    const treadL = TANK.radius * 1.8;
    for (const side of [-1, 1]) {
      const ty = side * (TANK.radius * 0.78);
      ctx.fillStyle = '#1b1f29';
      roundRect(ctx, -treadL / 2, ty - treadW / 2, treadL, treadW, 2.2);
      ctx.fill();
      // tread links scroll with movement
      ctx.fillStyle = 'rgba(150,160,180,0.55)';
      const linkCount = 6;
      for (let i = 0; i < linkCount; i++) {
        const px = -treadL / 2 + ((i + (tank.treadPhase % 1)) / linkCount) * treadL;
        ctx.fillRect(px, ty - treadW / 2 + 1, 1.6, treadW - 2);
      }
    }

    /* ---- hull ------------------------------------------------------- */
    const hullGrad = ctx.createLinearGradient(0, -TANK.radius, 0, TANK.radius);
    hullGrad.addColorStop(0, color.light);
    hullGrad.addColorStop(0.35, color.body);
    hullGrad.addColorStop(1, color.deep);
    ctx.fillStyle = hullGrad;
    roundRect(ctx, -TANK.radius * 0.95, -TANK.radius * 0.78, TANK.radius * 1.9, TANK.radius * 1.56, 4);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // hull top highlight
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    roundRect(ctx, -TANK.radius * 0.7, -TANK.radius * 0.6, TANK.radius * 1.4, TANK.radius * 0.35, 2);
    ctx.fill();

    ctx.restore();

    // turret in world space so the muzzle recoil stays believable
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(turret);
    const recoil = tank.recoil * 3.2;

    // barrel
    ctx.fillStyle = '#22262f';
    roundRect(ctx, TANK.radius * 0.4 - recoil, -2.6, TANK.radius * 0.95, 5.2, 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.fillRect(TANK.radius * 0.4 - recoil, -2.2, TANK.radius * 0.9, 1.2);

    // muzzle brake
    ctx.fillStyle = color.deep;
    roundRect(ctx, TANK.radius * 1.24 - recoil, -3.4, 4.5, 6.8, 1.6);
    ctx.fill();

    // turret dome
    const domeGrad = ctx.createRadialGradient(-2, -2, 1, 0, 0, TANK.radius * 0.8);
    domeGrad.addColorStop(0, color.light);
    domeGrad.addColorStop(0.7, color.body);
    domeGrad.addColorStop(1, color.deep);
    ctx.fillStyle = domeGrad;
    ctx.beginPath();
    ctx.arc(0, 0, TANK.radius * 0.72, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // hatch detail
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath();
    ctx.arc(-TANK.radius * 0.22, 0, 2.4, 0, TAU);
    ctx.fill();

    // tiny player number
    ctx.restore();

    if (tank.dmgFlash > 0) {
      ctx.save();
      ctx.globalAlpha = tank.dmgFlash * 0.7;
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(x, y, TANK.radius + 2, 0, TAU);
      ctx.fill();
      ctx.restore();
    }

    // name tag + hp pips
    drawTankTag(ctx, world, tank, t);
  }
}

function drawTankTag(ctx, world, tank, t) {
  const y = tank.y - TANK.radius - 14;
  ctx.save();
  ctx.font = '600 9px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // score pips
  const score = tank.score;
  ctx.fillStyle = hexA(tank.color.body, 0.4);
  ctx.beginPath();
  ctx.ellipse(tank.x, y + 7, 16, 5, 0, 0, TAU);
  ctx.fill();

  ctx.fillStyle = '#fff';
  ctx.fillText(String(score), tank.x, y + 7);

  // weapon ammo arc for limited weapons
  if (tank.weapon !== 'cannon') {
    const w = WEAPONS[tank.weapon];
    const max = w.ammo === Infinity ? 1 : w.ammo;
    const frac = clamp01(tank.ammo / max);
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(tank.x, tank.y, TANK.radius + 11, -Math.PI / 2, -Math.PI / 2 + TAU * frac);
    ctx.stroke();
    ctx.strokeStyle = w.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(tank.x, tank.y, TANK.radius + 11, -Math.PI / 2, -Math.PI / 2 + TAU * frac);
    ctx.stroke();
  }
  ctx.restore();
}

/* ---------------------------------------------------------------------- */
/*  Death rays                                                            */
/* ---------------------------------------------------------------------- */
function drawBeams(ctx, world, t) {
  for (const b of world.beams) {
    const active = b.age > 0.10 && b.age < b.duration - 0.15;
    if (!active) continue;
    const wobble = Math.sin(t * 40) * 1.5;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const len = 2000;
    const x2 = b.x + Math.cos(b.angle) * len;
    const y2 = b.y + Math.sin(b.angle) * len;

    const grad = ctx.createLinearGradient(b.x, b.y, x2, y2);
    grad.addColorStop(0, 'rgba(200,120,255,0.95)');
    grad.addColorStop(1, 'rgba(120,60,255,0.15)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = b.width + wobble;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = b.width * 0.35;
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.restore();
  }
}

/* ---------------------------------------------------------------------- */
/*  Particles + explosions                                               */
/* ---------------------------------------------------------------------- */
function drawParticles(ctx, world) {
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const p of world.particles) {
    const life = 1 - p.age / p.life;
    ctx.globalAlpha = clamp01(life);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.size * life, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

/* ---------------------------------------------------------------------- */
/*  Laser sight (player weapon preview)                                  */
/* ---------------------------------------------------------------------- */
export function drawLaserSight(ctx, world, sight) {
  const { points, color } = sight;
  if (!points || points.length < 4) return;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.strokeStyle = hexA(color, 0.35);
  ctx.lineWidth = 2;
  ctx.setLineDash([7, 7]);
  ctx.lineDashOffset = -(world.time * 40) % 14;
  ctx.beginPath();
  ctx.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
  ctx.stroke();
  ctx.setLineDash([]);

  // bounce markers
  for (let i = 2; i < points.length - 2; i += 2) {
    ctx.fillStyle = hexA(color, 0.5);
    ctx.beginPath();
    ctx.arc(points[i], points[i + 1], 2.5, 0, TAU);
    ctx.fill();
  }

  // impact marker
  const ex = points[points.length - 2];
  const ey = points[points.length - 1];
  ctx.strokeStyle = hexA(color, 0.8);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(ex, ey, 5 + Math.sin(world.time * 10) * 1.5, 0, TAU);
  ctx.stroke();
  ctx.restore();
}

/* ---------------------------------------------------------------------- */
/*  Overlays                                                              */
/* ---------------------------------------------------------------------- */
function drawArenaVignette(ctx, renderer) {
  const { w, h } = renderer;
  if (!renderer.vignette || renderer.vignette.w !== w || renderer.vignette.h !== h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.72);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, 'rgba(0,0,0,0.55)');
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
    renderer.vignette = { canvas: c, w, h };
  }
  ctx.drawImage(renderer.vignette.canvas, 0, 0, w, h);
}

/* ---------------------------------------------------------------------- */
/*  helpers                                                               */
/* ---------------------------------------------------------------------- */
export function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function hexA(hex, a) {
  if (hex.startsWith('rgba') || hex.startsWith('rgb')) return hex;
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${a})`;
}

export { toScreen };
