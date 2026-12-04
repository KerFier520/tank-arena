/* =========================================================================
 *  Maze generation + static geometry queries.
 *
 *  Layout: a block grid (30 x 18 blocks of 40px).  Interior is carved from a
 *  14 x 8 cell lattice where every cell is 2x2 blocks and walls are 1 block
 *  thick.  After the spanning tree we punch extra holes so the arena is
 *  "loopy" — loops matter because shells ricochet, and a perfect maze turns
 *  bounces into coin flips.
 * ========================================================================= */

import { WORLD } from './constants.js';
import { makeRng, rayVsRect } from './math.js';

/** Corridor width in blocks (2 blocks = 80px, enough for a 24px tank to duel in). */
export const CELL = 2;
/** Pitch is CELL + 1 so exactly one block of wall separates neighbouring cells. */
export const PITCH = CELL + 1;

export function gridDims() {
  return {
    w: Math.floor(WORLD.width / WORLD.block),
    h: Math.floor(WORLD.height / WORLD.block),
  };
}

export function createMaze(seed = 1, opts = {}) {
  const { w, h } = gridDims();
  const rng = makeRng(seed);
  const grid = new Uint8Array(w * h).fill(1);

  // Interior spans blocks [1 .. w-2]. A lattice of n cells occupies
  // n*PITCH - 1 blocks (the last cell needs no trailing wall), so pick the
  // largest n that fits and centre the leftover as extra rim.
  const innerW = w - 2;
  const innerH = h - 2;
  const cellsX = Math.max(2, Math.floor((innerW + 1) / PITCH));
  const cellsY = Math.max(2, Math.floor((innerH + 1) / PITCH));
  const corridorW = CELL; // blocks of walkable width per cell

  const offsetX = 1 + Math.floor((innerW - (cellsX * PITCH - 1)) / 2);
  const offsetY = 1 + Math.floor((innerH - (cellsY * PITCH - 1)) / 2);

  const cellToBlock = (cx, cy) => ({ bx: offsetX + cx * PITCH, by: offsetY + cy * PITCH });
  const carveCell = (cx, cy) => {
    const { bx, by } = cellToBlock(cx, cy);
    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < CELL; x++) grid[(by + y) * w + (bx + x)] = 0;
    }
  };
  const carveLink = (ax, ay, bx2, by2) => {
    const a = cellToBlock(ax, ay);
    const b = cellToBlock(bx2, by2);
    if (a.by === b.by) {
      const y0 = a.by;
      const x0 = Math.min(a.bx, b.bx);
      const span = Math.abs(b.bx - a.bx) + corridorW;
      for (let x = 0; x < span; x++) {
        for (let y = 0; y < CELL; y++) grid[(y0 + y) * w + (x0 + x)] = 0;
      }
    } else {
      const x0 = a.bx;
      const y0 = Math.min(a.by, b.by);
      const span = Math.abs(b.by - a.by) + corridorW;
      for (let y = 0; y < span; y++) {
        for (let x = 0; x < CELL; x++) grid[(y0 + y) * w + (x0 + x)] = 0;
      }
    }
  };

  /* ---- 1. randomised depth-first spanning tree ------------------------- */
  const visited = new Uint8Array(cellsX * cellsY);
  const stack = [];
  const startX = rng.int(cellsX);
  const startY = rng.int(cellsY);
  stack.push([startX, startY]);
  visited[startY * cellsX + startX] = 1;
  carveCell(startX, startY);

  while (stack.length) {
    const [cx, cy] = stack[stack.length - 1];
    const neighbours = [];
    if (cx > 0 && !visited[cy * cellsX + cx - 1]) neighbours.push([-1, 0]);
    if (cx < cellsX - 1 && !visited[cy * cellsX + cx + 1]) neighbours.push([1, 0]);
    if (cy > 0 && !visited[(cy - 1) * cellsX + cx]) neighbours.push([0, -1]);
    if (cy < cellsY - 1 && !visited[(cy + 1) * cellsX + cx]) neighbours.push([0, 1]);
    if (!neighbours.length) {
      stack.pop();
      continue;
    }
    const [dx, dy] = neighbours[rng.int(neighbours.length)];
    const nx = cx + dx;
    const ny = cy + dy;
    carveLink(cx, cy, nx, ny);
    carveCell(nx, ny);
    visited[ny * cellsX + nx] = 1;
    stack.push([nx, ny]);
  }

  /* ---- 2. punch loops -------------------------------------------------- */
  const loopTarget = Math.round(cellsX * cellsY * (opts.loopiness ?? 0.26));
  let punched = 0;
  let guard = 0;
  while (punched < loopTarget && guard++ < loopTarget * 40) {
    const cx = rng.int(cellsX - 1);
    const cy = rng.int(cellsY - 1);
    const horizontal = rng.chance(0.5);
    if (horizontal) carveLink(cx, cy, cx + 1, cy);
    else carveLink(cx, cy, cx, cy + 1);
    punched++;
  }

  /* ---- 3. carve 1-2 plazas so there are real duelling spaces ----------- */
  const plazaCount = opts.plazas ?? rng.int(2) + 1;
  const plazas = [];
  for (let i = 0; i < plazaCount; i++) {
    const pw = rng.int(2) + 1; // cells wide
    const ph = rng.int(2) + 1;
    const px = rng.int(Math.max(1, cellsX - pw));
    const py = rng.int(Math.max(1, cellsY - ph));
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) carveCell(px + x, py + y);
    }
    // connect plaza to neighbours so it is never sealed
    for (let y = 0; y < ph; y++) carveLink(px, py + y, Math.max(0, px - 1), py + y);
    for (let x = 0; x < pw; x++) carveLink(px + x, py, px + x, Math.max(0, py - 1));
    plazas.push({ x: px, y: py, w: pw, h: ph });
  }

  /* ---- 4. rim is always solid ----------------------------------------- */
  for (let x = 0; x < w; x++) {
    grid[x] = 1;
    grid[(h - 1) * w + x] = 1;
  }
  for (let y = 0; y < h; y++) {
    grid[y * w] = 1;
    grid[y * w + w - 1] = 1;
  }

  const maze = {
    w,
    h,
    block: WORLD.block,
    seed,
    grid,
    cellW: cellsX,
    cellH: cellsY,
    plazas,
  };

  maze.offsetX = offsetX;
  maze.offsetY = offsetY;
  maze.rects = buildWallRects(grid, w, h, WORLD.block);
  maze.theme = opts.theme ?? null;
  maze.spawnPoints = computeSpawns(maze, rng);
  maze.pickupSpots = computePickupSpots(maze, rng);

  return maze;
}

/* ---------------------------------------------------------------------- */
/*  Merge wall cells into big rectangles (render + coarse collision)       */
/* ---------------------------------------------------------------------- */
export function buildWallRects(grid, w, h, block) {
  const rects = [];
  // openRuns[y][x] = width of the run starting at x, 0 if wall/used
  const used = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!grid[idx] || used[idx]) continue;
      let runW = 0;
      while (x + runW < w && grid[y * w + x + runW] && !used[y * w + x + runW]) runW++;
      let runH = 1;
      outer: while (y + runH < h) {
        for (let k = 0; k < runW; k++) {
          const j = (y + runH) * w + x + k;
          if (!grid[j] || used[j]) break outer;
        }
        runH++;
      }
      for (let yy = 0; yy < runH; yy++) {
        for (let xx = 0; xx < runW; xx++) used[(y + yy) * w + x + xx] = 1;
      }
      rects.push({
        x: x * block,
        y: y * block,
        w: runW * block,
        h: runH * block,
      });
    }
  }
  return rects;
}

/* ---------------------------------------------------------------------- */
/*  Spawns: greedy farthest-point sampling over free cells                 */
/* ---------------------------------------------------------------------- */
function computeSpawns(maze, rng) {
  const { cellW, cellH, block } = maze;
  const centres = [];
  for (let cy = 0; cy < cellH; cy++) {
    for (let cx = 0; cx < cellW; cx++) {
      const x = (maze.offsetX + cx * PITCH) * block + CELL * block * 0.5;
      const y = (maze.offsetY + cy * PITCH) * block + CELL * block * 0.5;
      if (!isWallAtBlock(maze, x, y) && openNeighbours(maze, cx, cy) >= 2) {
        centres.push({ x, y, cx, cy, spacing: 0 });
      }
    }
  }
  if (!centres.length) return [{ x: WORLD.width / 2, y: WORLD.height / 2 }];

  const chosen = [];
  const first = centres[rng.int(centres.length)];
  chosen.push(first);
  while (chosen.length < 4 && chosen.length < centres.length) {
    let best = null;
    let bestD = -1;
    for (const c of centres) {
      let minD = Infinity;
      for (const s of chosen) {
        const d = (c.x - s.x) ** 2 + (c.y - s.y) ** 2;
        if (d < minD) minD = d;
      }
      if (minD > bestD) {
        bestD = minD;
        best = c;
      }
    }
    if (!best) break;
    chosen.push(best);
    for (const s of chosen) s.spacing = bestD;
  }

  return chosen.map((c, i) => ({
    x: c.x,
    y: c.y,
    cx: c.cx,
    cy: c.cy,
    facing: Math.atan2(WORLD.height / 2 - c.y, WORLD.width / 2 - c.x) + (i % 2 ? 0.35 : -0.35),
  }));
}

function openNeighbours(maze, cx, cy) {
  const { w, h } = maze;
  const bx = maze.offsetX + cx * PITCH;
  const by = maze.offsetY + cy * PITCH;
  const open = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    return maze.grid[y * w + x] === 0;
  };
  let count = 0;
  if (open(bx - 1, by) || open(bx - 1, by + CELL - 1)) count++;
  if (open(bx + CELL, by) || open(bx + CELL, by + CELL - 1)) count++;
  if (open(bx, by - 1) || open(bx + CELL - 1, by - 1)) count++;
  if (open(bx, by + CELL) || open(bx + CELL - 1, by + CELL)) count++;
  return count;
}

/* ---------------------------------------------------------------------- */
/*  Item spots: prefer dead ends then plazas, keep them away from spawns   */
/* ---------------------------------------------------------------------- */
function computePickupSpots(maze, rng) {
  const { cellW, cellH, block } = maze;
  const spots = [];
  for (let cy = 0; cy < cellH; cy++) {
    for (let cx = 0; cx < cellW; cx++) {
      const x = (maze.offsetX + cx * PITCH) * block + CELL * block * 0.5;
      const y = (maze.offsetY + cy * PITCH) * block + CELL * block * 0.5;
      if (isWallAtBlock(maze, x, y)) continue;
      const deg = openNeighbours(maze, cx, cy);
      let w = deg === 1 ? 3 : deg === 2 ? 2 : 1;
      if (maze.plazas.some((p) => cx >= p.x && cx < p.x + p.w && cy >= p.y && cy < p.y + p.h)) w += 1.5;
      spots.push({ x, y, weight: w });
    }
  }
  const minSpawnDist = 150 * 150;
  const filtered = spots.filter((s) =>
    maze.spawnPoints.every((sp) => (sp.x - s.x) ** 2 + (sp.y - s.y) ** 2 > minSpawnDist)
  );
  const pool = (filtered.length ? filtered : spots).sort((a, b) => b.weight - a.weight);
  // shuffle within weight bands a little so runs differ
  return rng.shuffle(pool.slice(0, Math.max(8, Math.ceil(pool.length * 0.7))));
}

/* ---------------------------------------------------------------------- */
/*  Queries                                                               */
/* ---------------------------------------------------------------------- */
export function isWallAtBlock(maze, x, y) {
  const bx = Math.floor(x / maze.block);
  const by = Math.floor(y / maze.block);
  if (bx < 0 || by < 0 || bx >= maze.w || by >= maze.h) return true;
  return maze.grid[by * maze.w + bx] === 1;
}

export function isWallBlockCell(maze, bx, by) {
  if (bx < 0 || by < 0 || bx >= maze.w || by >= maze.h) return true;
  return maze.grid[by * maze.w + bx] === 1;
}

/**
 * Voxel DDA raycast. dir must be unit length.
 * Returns { hit, dist, nx, ny, x, y } — dist is distance until impact.
 */
export function castRay(maze, x0, y0, dx, dy, maxDist = 4000) {
  const B = maze.block;
  let bx = Math.floor(x0 / B);
  let by = Math.floor(y0 / B);
  const stepX = dx > 0 ? 1 : -1;
  const stepY = dy > 0 ? 1 : -1;
  const invDx = dx !== 0 ? 1 / Math.abs(dx) : Infinity;
  const invDy = dy !== 0 ? 1 / Math.abs(dy) : Infinity;

  let tMaxX;
  let tMaxY;
  if (dx > 0) tMaxX = ((bx + 1) * B - x0) * invDx;
  else if (dx < 0) tMaxX = (x0 - bx * B) * invDx;
  else tMaxX = Infinity;

  if (dy > 0) tMaxY = ((by + 1) * B - y0) * invDy;
  else if (dy < 0) tMaxY = (y0 - by * B) * invDy;
  else tMaxY = Infinity;

  const tDeltaX = B * invDx;
  const tDeltaY = B * invDy;
  const maxCells = Math.ceil(maxDist / B) + 4;

  let nx = 0;
  let ny = 0;
  let travelled = 0;

  // If we start on/inside a wall cell (happens when a bounce vertex sits exactly
  // on a surface), walk forward to the first free cell first, otherwise the ray
  // immediately "hits" the wall under our feet at distance ~0.
  if (bx >= 0 && by >= 0 && bx < maze.w && by < maze.h && maze.grid[by * maze.w + bx]) {
    for (let i = 0; i < 8; i++) {
      if (tMaxX < tMaxY) {
        travelled = tMaxX;
        tMaxX += tDeltaX;
        bx += stepX;
        nx = -stepX;
        ny = 0;
      } else {
        travelled = tMaxY;
        tMaxY += tDeltaY;
        by += stepY;
        nx = 0;
        ny = -stepY;
      }
      if (bx < 0 || by < 0 || bx >= maze.w || by >= maze.h) {
        return { hit: true, dist: travelled, nx, ny, x: x0 + dx * travelled, y: y0 + dy * travelled };
      }
      if (!maze.grid[by * maze.w + bx]) break;
      if (travelled > 3 * B) break;
    }
  }

  for (let i = 0; i < maxCells; i++) {
    if (tMaxX < tMaxY) {
      travelled = tMaxX;
      tMaxX += tDeltaX;
      bx += stepX;
      nx = -stepX;
      ny = 0;
    } else {
      travelled = tMaxY;
      tMaxY += tDeltaY;
      by += stepY;
      nx = 0;
      ny = -stepY;
    }
    if (travelled > maxDist) break;
    if (bx < 0 || by < 0 || bx >= maze.w || by >= maze.h) {
      return { hit: true, dist: travelled, nx, ny, x: x0 + dx * travelled, y: y0 + dy * travelled };
    }
    if (maze.grid[by * maze.w + bx]) {
      return { hit: true, dist: travelled, nx, ny, x: x0 + dx * travelled, y: y0 + dy * travelled };
    }
  }
  return { hit: false, dist: maxDist, nx: 0, ny: 0, x: x0 + dx * maxDist, y: y0 + dy * maxDist };
}

/** Exact LOS between two points (grid DDA, no radius). */
export function lineOfSight(maze, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return true;
  const hit = castRay(maze, ax, ay, dx / len, dy / len, len);
  return !hit.hit || hit.dist >= len - 0.001;
}

/** Nearest wall point for a circle — used for collision resolution. */
export function resolveCircle(maze, x, y, r) {
  const B = maze.block;
  const minBx = Math.floor((x - r) / B);
  const maxBx = Math.floor((x + r) / B);
  const minBy = Math.floor((y - r) / B);
  const maxBy = Math.floor((y + r) / B);
  let nx = 0;
  let ny = 0;
  let depth = 0;
  for (let by = minBy; by <= maxBy; by++) {
    for (let bx = minBx; bx <= maxBx; bx++) {
      if (!isWallBlockCell(maze, bx, by)) continue;
      const hit = circleCell(x, y, r, bx * B, by * B, B);
      if (hit && hit.depth > depth) {
        depth = hit.depth;
        nx = hit.nx;
        ny = hit.ny;
      }
    }
  }
  if (depth <= 0) return null;
  // A single push can land inside a neighbouring wall on diagonal corners.
  // Nudge out, then re-solve and accumulate so the caller always gets a free spot.
  let px = x + nx * (depth + 0.01);
  let py = y + ny * (depth + 0.01);
  for (let iter = 0; iter < 4; iter++) {
    const again = resolveCircleRaw(maze, px, py, r);
    if (!again) return { x: px, y: py, nx, ny, depth: Math.hypot(px - x, py - y) };
    px += again.nx * (again.depth + 0.01);
    py += again.ny * (again.depth + 0.01);
    nx = again.nx;
    ny = again.ny;
  }
  // Last-resort safety net: a point buried in a wall band cannot be pushed
  // out along one axis, so snap it to the nearest open block centre.
  if (isWallAtBlock(maze, px, py)) {
    const spot = nearestOpenSpot(maze, px, py);
    if (spot) return { x: spot.x, y: spot.y, nx: 0, ny: -1, depth: Math.hypot(spot.x - x, spot.y - y) };
  }
  return { x: px, y: py, nx, ny, depth: Math.hypot(px - x, py - y) };
}

function nearestOpenSpot(maze, x, y) {
  const B = maze.block;
  const cx = Math.floor(x / B);
  const cy = Math.floor(y / B);
  for (let ring = 1; ring <= 8; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const bx = cx + dx;
        const by = cy + dy;
        if (!isWallBlockCell(maze, bx, by)) {
          return { x: (bx + 0.5) * B, y: (by + 0.5) * B };
        }
      }
    }
  }
  return null;
}

function resolveCircleRaw(maze, x, y, r) {
  const B = maze.block;
  const minBx = Math.floor((x - r) / B);
  const maxBx = Math.floor((x + r) / B);
  const minBy = Math.floor((y - r) / B);
  const maxBy = Math.floor((y + r) / B);
  let nx = 0;
  let ny = 0;
  let depth = 0;
  for (let by = minBy; by <= maxBy; by++) {
    for (let bx = minBx; bx <= maxBx; bx++) {
      if (!isWallBlockCell(maze, bx, by)) continue;
      const hit = circleCell(x, y, r, bx * B, by * B, B);
      if (hit && hit.depth > depth) {
        depth = hit.depth;
        nx = hit.nx;
        ny = hit.ny;
      }
    }
  }
  if (depth <= 0) return null;
  return { nx, ny, depth };
}

function circleCell(cx, cy, r, rx, ry, size) {
  const px = Math.max(rx, Math.min(cx, rx + size));
  const py = Math.max(ry, Math.min(cy, ry + size));
  const dx = cx - px;
  const dy = cy - py;
  const d2 = dx * dx + dy * dy;
  if (d2 > r * r) return null;
  if (d2 > 1e-9) {
    const d = Math.sqrt(d2);
    return { nx: dx / d, ny: dy / d, depth: r - d };
  }
  const left = cx - rx;
  const right = rx + size - cx;
  const top = cy - ry;
  const bottom = ry + size - cy;
  const m = Math.min(left, right, top, bottom);
  if (m === left) return { nx: -1, ny: 0, depth: r + left };
  if (m === right) return { nx: 1, ny: 0, depth: r + right };
  if (m === top) return { nx: 0, ny: -1, depth: r + top };
  return { nx: 0, ny: 1, depth: r + bottom };
}

/** Full path obstruction test used by the AI (cheap thick-ray). */
export function thickLineBlocked(maze, ax, ay, bx, by, r) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return false;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy * r;
  const py = ux * r;
  const a = castRay(maze, ax + px, ay + py, ux, uy, len);
  if (a.hit && a.dist < len) return true;
  const b = castRay(maze, ax - px, ay - py, ux, uy, len);
  if (b.hit && b.dist < len) return true;
  return false;
}

/* ---------------------------------------------------------------------- */
/*  Grid BFS distance field, used for AI navigation and spawn fairness     */
/* ---------------------------------------------------------------------- */
export function buildDistanceField(maze, targetX, targetY, out = null) {
  const { w, h, block } = maze;
  const dist = out && out.length === w * h ? out : new Int32Array(w * h);
  dist.fill(-1);
  const tx = Math.floor(targetX / block);
  const ty = Math.floor(targetY / block);
  if (tx < 0 || ty < 0 || tx >= w || ty >= h) return dist;
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  if (maze.grid[ty * w + tx]) return dist;
  dist[ty * w + tx] = 0;
  queue[tail++] = ty * w + tx;
  while (head < tail) {
    const idx = queue[head++];
    const x = idx % w;
    const y = (idx / w) | 0;
    const d = dist[idx];
    if (x > 0 && dist[idx - 1] === -1 && !maze.grid[idx - 1]) {
      dist[idx - 1] = d + 1;
      queue[tail++] = idx - 1;
    }
    if (x < w - 1 && dist[idx + 1] === -1 && !maze.grid[idx + 1]) {
      dist[idx + 1] = d + 1;
      queue[tail++] = idx + 1;
    }
    if (y > 0 && dist[idx - w] === -1 && !maze.grid[idx - w]) {
      dist[idx - w] = d + 1;
      queue[tail++] = idx - w;
    }
    if (y < h - 1 && dist[idx + w] === -1 && !maze.grid[idx + w]) {
      dist[idx + w] = d + 1;
      queue[tail++] = idx + w;
    }
  }
  return dist;
}

export function sampleField(maze, field, x, y) {
  const bx = Math.floor(x / maze.block);
  const by = Math.floor(y / maze.block);
  if (bx < 0 || by < 0 || bx >= maze.w || by >= maze.h) return -1;
  return field[by * maze.w + bx];
}

/** Walk downhill on a distance field — returns a world-space waypoint. */
export function descendField(maze, field, x, y, lookahead = 3) {
  const { w, h, block } = maze;
  let bx = Math.floor(x / block);
  let by = Math.floor(y / block);
  let best = sampleField(maze, field, x, y);
  if (best < 0) return null;
  const visited = new Set();
  for (let step = 0; step < lookahead; step++) {
    visited.add(by * w + bx);
    let nbx = bx;
    let nby = by;
    let nb = best;
    const cand = [
      [bx - 1, by], [bx + 1, by], [bx, by - 1], [bx, by + 1],
      [bx - 1, by - 1], [bx + 1, by - 1], [bx - 1, by + 1], [bx + 1, by + 1],
    ];
    for (const [cx, cy] of cand) {
      if (cx < 0 || cy < 0 || cx >= w || cy >= h) continue;
      const key = cy * w + cx;
      if (visited.has(key)) continue;
      const v = field[key];
      if (v < 0) continue;
      if (v < nb) {
        nb = v;
        nbx = cx;
        nby = cy;
      }
    }
    if (nb >= best) break;
    bx = nbx;
    by = nby;
    best = nb;
  }
  return { x: (bx + 0.5) * block, y: (by + 0.5) * block };
}

/** Wall hit test for point-vs-merged-rect (render helpers / debug). */
export function pointInWall(maze, x, y) {
  for (const r of maze.rects) {
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return true;
  }
  return false;
}

export { rayVsRect };

/* ---------------------------------------------------------------------- */
/*  A* path on the block grid                                             */
/*  Greedy field descent gets stuck against corridor walls; a real path   */
/*  gives the AI a sequence of waypoints it can actually drive.           */
/* ---------------------------------------------------------------------- */
export function findPath(maze, sx, sy, gx, gy, maxNodes = 6000) {
  const { w, h, block } = maze;
  const sbx = Math.floor(clamp(sx / block, 0, w - 1));
  const sby = Math.floor(clamp(sy / block, 0, h - 1));
  const gbx = Math.floor(clamp(gx / block, 0, w - 1));
  const gby = Math.floor(clamp(gy / block, 0, h - 1));
  if (maze.grid[sby * w + sbx] || maze.grid[gby * w + gbx]) return null;
  if (sbx === gbx && sby === gby) return [{ x: gx, y: gy }];

  const start = sby * w + sbx;
  const goal = gby * w + gbx;
  const open = [start];
  const came = new Int32Array(w * h).fill(-1);
  const gScore = new Float32Array(w * h).fill(Infinity);
  const closed = new Uint8Array(w * h);
  const fScore = new Float32Array(w * h).fill(Infinity);
  gScore[start] = 0;
  fScore[start] = Math.abs(sbx - gbx) + Math.abs(sby - gby);
  came[start] = start;
  let expanded = 0;

  const neighbours = [
    [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
  ];

  while (open.length && expanded++ < maxNodes) {
    // pick the lowest f (small N — a linear scan is fine and allocation-free)
    let bestI = 0;
    for (let i = 1; i < open.length; i++) {
      if (fScore[open[i]] < fScore[open[bestI]]) bestI = i;
    }
    const cur = open[bestI];
    open[bestI] = open[open.length - 1];
    open.pop();
    if (cur === goal) break;
    if (closed[cur]) continue;
    closed[cur] = 1;

    const cx = cur % w;
    const cy = (cur / w) | 0;
    for (const [dx, dy, cost] of neighbours) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 1 || ny < 1 || nx >= w - 1 || ny >= h - 1) continue;
      const ni = ny * w + nx;
      if (maze.grid[ni] || closed[ni]) continue;
      // no corner cutting on diagonals
      if (dx && dy && (maze.grid[cy * w + nx] || maze.grid[ny * w + cx])) continue;
      const tentative = gScore[cur] + cost;
      if (tentative >= gScore[ni]) continue;
      gScore[ni] = tentative;
      fScore[ni] = tentative + Math.abs(nx - gbx) + Math.abs(ny - gby);
      came[ni] = cur;
      open.push(ni);
    }
  }

  if (came[goal] < 0) return null;
  const path = [];
  let node = goal;
  while (node !== start) {
    path.push({ x: (node % w) * block + block / 2, y: Math.floor(node / w) * block + block / 2 });
    node = came[node];
  }
  path.reverse();
  path.push({ x: gx, y: gy });
  return path;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Shorten a path by skipping waypoints with clear line of sight. */
export function smoothPath(maze, path, radius) {
  if (!path || path.length <= 2) return path ? path.slice() : [];
  const out = [];
  let i = 0;
  while (i < path.length - 1) {
    let j = path.length - 1;
    for (; j > i + 1; j--) {
      if (!thickLineBlocked(maze, path[i].x, path[i].y, path[j].x, path[j].y, radius)) break;
    }
    // j is always > i here, so the loop cannot stall on the same index
    out.push(path[j]);
    i = j;
  }
  return out;
}
