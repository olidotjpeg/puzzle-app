// Voronoi + simplex-noise puzzle piece generation.
//
// Fully seeded and deterministic: the same roomSeed + image dimensions produce
// bit-identical pieces on every client (and on the server, which imports this
// module for authoritative snap validation). Keep this file free of DOM APIs.

import { createNoise2D } from 'simplex-noise';

export interface PieceShape {
  id: number;
  /** Polygon vertices as (x, y) pairs in image coordinates. */
  polygon: Float32Array;
  /** Original Voronoi seed point (UV mapping / labeling). */
  seedX: number;
  seedY: number;
  /** Adjacent piece ids (cells sharing a perturbed edge). */
  neighbors: number[];
  /** Bounding box of the polygon — its origin is also the piece's correct board position. */
  bboxX: number;
  bboxY: number;
  bboxW: number;
  bboxH: number;
}

const NOISE_FREQ = 0.008;
const NOISE_AMP = 18;
const SEGMENT_LEN = 6; // px between subdivision points on perturbed edges
const TAB_MIN_EDGE = 40; // edges shorter than this get noise only, no tab

/** Average seed spacing — also drives tab size and the server's snap radius. */
export function seedSpacing(width: number, height: number, pieceCount: number): number {
  return Math.sqrt((width * height) / pieceCount) * 0.8;
}

/** Small fast seeded PRNG (32-bit state). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Step 1 — Poisson disk sampling (Bridson's algorithm)
// ---------------------------------------------------------------------------

function poissonDisk(rng: () => number, width: number, height: number, minDist: number): number[] {
  const k = 30;
  const cellSize = minDist / Math.SQRT2;
  const gridW = Math.ceil(width / cellSize);
  const gridH = Math.ceil(height / cellSize);
  const grid = new Int32Array(gridW * gridH).fill(-1);
  const points: number[] = []; // flat x,y
  const active: number[] = []; // point indices

  const tooClose = (x: number, y: number): boolean => {
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    for (let oy = Math.max(0, gy - 2); oy <= Math.min(gridH - 1, gy + 2); oy++) {
      for (let ox = Math.max(0, gx - 2); ox <= Math.min(gridW - 1, gx + 2); ox++) {
        const idx = grid[oy * gridW + ox];
        if (idx < 0) continue;
        const dx = points[idx * 2] - x;
        const dy = points[idx * 2 + 1] - y;
        if (dx * dx + dy * dy < minDist * minDist) return true;
      }
    }
    return false;
  };

  const insert = (x: number, y: number) => {
    const idx = points.length / 2;
    points.push(x, y);
    grid[Math.floor(y / cellSize) * gridW + Math.floor(x / cellSize)] = idx;
    active.push(idx);
  };

  insert(rng() * width, rng() * height);

  while (active.length > 0) {
    const ai = Math.floor(rng() * active.length);
    const pi = active[ai];
    const px = points[pi * 2];
    const py = points[pi * 2 + 1];
    let found = false;
    for (let attempt = 0; attempt < k; attempt++) {
      const angle = rng() * Math.PI * 2;
      const radius = minDist * (1 + rng());
      const x = px + Math.cos(angle) * radius;
      const y = py + Math.sin(angle) * radius;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      if (tooClose(x, y)) continue;
      insert(x, y);
      found = true;
      break;
    }
    if (!found) {
      active[ai] = active[active.length - 1];
      active.pop();
    }
  }
  return points;
}

// ---------------------------------------------------------------------------
// Step 2 — Voronoi cells via half-plane clipping (brute force, fine for <200)
// ---------------------------------------------------------------------------

interface TaggedCell {
  // pts[i] is a vertex; tags[i] identifies the edge from pts[i] to pts[i+1]:
  // the neighboring seed index whose bisector created it, or -1 for the image border.
  pts: { x: number; y: number }[];
  tags: number[];
}

function computeCell(i: number, seeds: number[], width: number, height: number): TaggedCell {
  let pts = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
  let tags = [-1, -1, -1, -1];
  const sx = seeds[i * 2];
  const sy = seeds[i * 2 + 1];
  const count = seeds.length / 2;

  for (let j = 0; j < count; j++) {
    if (j === i || pts.length === 0) continue;
    const jx = seeds[j * 2];
    const jy = seeds[j * 2 + 1];
    // Keep the half-plane closer to seed i than seed j.
    const mx = (sx + jx) / 2;
    const my = (sy + jy) / 2;
    const dx = jx - sx;
    const dy = jy - sy;
    const side = (p: { x: number; y: number }) => (p.x - mx) * dx + (p.y - my) * dy;

    const outPts: { x: number; y: number }[] = [];
    const outTags: number[] = [];
    for (let a = 0; a < pts.length; a++) {
      const cur = pts[a];
      const nxt = pts[(a + 1) % pts.length];
      const sc = side(cur);
      const sn = side(nxt);
      const intersect = () => {
        const u = sc / (sc - sn);
        return { x: cur.x + (nxt.x - cur.x) * u, y: cur.y + (nxt.y - cur.y) * u };
      };
      if (sc <= 0) {
        outPts.push(cur);
        outTags.push(tags[a]);
        if (sn > 0) {
          // Exiting the half-plane: the boundary now runs along the bisector with j.
          outPts.push(intersect());
          outTags.push(j);
        }
      } else if (sn <= 0) {
        // Re-entering: remainder of the original edge keeps its tag.
        outPts.push(intersect());
        outTags.push(tags[a]);
      }
    }
    pts = outPts;
    tags = outTags;
  }
  return { pts, tags };
}

// ---------------------------------------------------------------------------
// Step 3 — Edge perturbation with shared simplex noise
// ---------------------------------------------------------------------------

// Quantize so both cells sharing an edge feed bit-identical coordinates to the
// noise function (half-plane clipping agrees only up to float rounding).
function quant(v: number): number {
  return Math.round(v * 100) / 100;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep01(t: number): number {
  const s = clamp(t, 0, 1);
  return s * s * (3 - 2 * s);
}

/**
 * Interior points for one edge in canonical (u, v) coordinates — u along the
 * edge, v along its normal. Combines simplex-noise wobble with a jigsaw tab
 * (a knob whose head is wider than its neck) in the middle of the edge.
 * Everything derives from the canonical quantized endpoints, so the two cells
 * sharing the edge produce bit-identical point lists.
 */
function buildEdgePoints(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  len: number,
  noise2D: (x: number, y: number) => number,
  amplitude: number,
  maxTab: number,
): number[] {
  const dirX = (ex - sx) / len;
  const dirY = (ey - sy) / len;
  const out: number[] = [];

  const tabR = Math.min(len * 0.14, maxTab);
  const hasTab = len >= TAB_MIN_EDGE && tabR >= 5;

  const noiseV = (u: number): number => {
    const t = u / len;
    // Taper to zero at the shared Voronoi vertices...
    let w = smoothstep01(Math.min(t, 1 - t) / 0.3);
    // ...and flatten the baseline under the tab head so it can't collide.
    if (hasTab) w *= smoothstep01((Math.abs(u - len / 2) - tabR) / tabR);
    const px = sx + dirX * u;
    const py = sy + dirY * u;
    return noise2D(px * NOISE_FREQ, py * NOISE_FREQ) * amplitude * w;
  };

  if (!hasTab) {
    const segs = Math.max(1, Math.round(len / SEGMENT_LEN));
    for (let k = 1; k < segs; k++) {
      const u = (len * k) / segs;
      out.push(u, noiseV(u));
    }
    return out;
  }

  // Which side the knob protrudes toward — same answer for both cells since
  // it's sampled at the canonical edge midpoint.
  const midX = (sx + ex) / 2;
  const midY = (sy + ey) / 2;
  const side = noise2D(midX * 0.05 + 137.7, midY * 0.05 - 91.3) >= 0 ? 1 : -1;

  const m = len / 2;
  const neck = tabR * 0.5; // neck half-width at the baseline
  const headH = tabR; // head circle center height above the baseline

  // Left baseline up to the neck base.
  const segsL = Math.max(1, Math.round((m - neck) / SEGMENT_LEN));
  for (let k = 1; k <= segsL; k++) {
    const u = ((m - neck) * k) / segsL;
    out.push(u, noiseV(u)); // k === segsL lands exactly on the neck base, v = 0
  }

  // Knob outline: tangent lines from the neck bases to the head circle, then
  // an arc over the head. Tangency requires sqrt(neck² + headH²) > tabR,
  // which holds for neck = 0.5r, headH = r.
  const d = Math.sqrt(neck * neck + headH * headH);
  const tangentOff = Math.acos(tabR / d);
  // Angles in the head-circle frame (computed for side = +1, v mirrored after).
  let a1 = Math.atan2(-headH, -neck) - tangentOff; // left tangent point
  const a2 = Math.atan2(-headH, neck) + tangentOff; // right tangent point
  if (a1 < a2) a1 += Math.PI * 2; // traverse over the top of the head
  const arcSteps = Math.max(8, Math.round(((a1 - a2) * tabR) / SEGMENT_LEN));
  for (let k = 0; k <= arcSteps; k++) {
    const phi = a1 + ((a2 - a1) * k) / arcSteps;
    out.push(m + tabR * Math.cos(phi), side * (headH + tabR * Math.sin(phi)));
  }

  // Right neck base, then the baseline out to the far vertex.
  const segsR = Math.max(1, Math.round((len - m - neck) / SEGMENT_LEN));
  for (let k = 0; k < segsR; k++) {
    const u = m + neck + ((len - m - neck) * k) / segsR;
    out.push(u, noiseV(u)); // k === 0 is the neck base, v = 0
  }
  return out;
}

function perturbCell(
  cell: TaggedCell,
  noise2D: (x: number, y: number) => number,
  amplitude: number,
  maxTab: number,
  width: number,
  height: number,
): number[] {
  const out: number[] = [];
  const n = cell.pts.length;
  for (let i = 0; i < n; i++) {
    const a = cell.pts[i];
    const b = cell.pts[(i + 1) % n];
    const ax = quant(a.x);
    const ay = quant(a.y);
    const bx = quant(b.x);
    const by = quant(b.y);
    out.push(ax, ay);
    if (cell.tags[i] < 0) continue; // image border stays straight

    // Canonical endpoint order so both cells sharing this edge compute the
    // exact same subdivision points, noise samples, and normal direction.
    let sx = ax, sy = ay, ex = bx, ey = by;
    const flipped = ex < sx || (ex === sx && ey < sy);
    if (flipped) {
      sx = bx; sy = by; ex = ax; ey = ay;
    }
    const len = Math.sqrt((ex - sx) * (ex - sx) + (ey - sy) * (ey - sy));
    if (len < SEGMENT_LEN * 2) continue;
    const dirX = (ex - sx) / len;
    const dirY = (ey - sy) / len;
    const nx = -dirY;
    const ny = dirX;

    const local = buildEdgePoints(sx, sy, ex, ey, len, noise2D, amplitude, maxTab);
    const world: number[] = [];
    for (let p = 0; p < local.length; p += 2) {
      const u = local[p];
      const v = local[p + 1];
      world.push(
        clamp(sx + dirX * u + nx * v, 0, width),
        clamp(sy + dirY * u + ny * v, 0, height),
      );
    }
    if (flipped) {
      for (let p = world.length - 2; p >= 0; p -= 2) out.push(world[p], world[p + 1]);
    } else {
      out.push(...world);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function generatePieces(
  roomSeed: number,
  width: number,
  height: number,
  pieceCount = 40,
): PieceShape[] {
  const rng = mulberry32(roomSeed);
  const noise2D = createNoise2D(mulberry32((roomSeed ^ 0x9e3779b9) >>> 0));

  // Min distance scales with image size / sqrt(pieceCount); the 0.8 factor
  // tunes Bridson packing density so the cell count lands near pieceCount.
  const minDist = seedSpacing(width, height, pieceCount);
  const seeds = poissonDisk(rng, width, height, minDist);
  const count = seeds.length / 2;

  // Keep the amplitude below a quarter of the seed spacing so warped edges
  // can't fold into each other on small pieces; cap tab heads the same way.
  const amplitude = Math.min(NOISE_AMP, minDist * 0.25);
  const maxTab = minDist * 0.22;

  const pieces: PieceShape[] = [];
  for (let i = 0; i < count; i++) {
    const cell = computeCell(i, seeds, width, height);
    const flat = perturbCell(cell, noise2D, amplitude, maxTab, width, height);
    const polygon = new Float32Array(flat);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let v = 0; v < polygon.length; v += 2) {
      if (polygon[v] < minX) minX = polygon[v];
      if (polygon[v] > maxX) maxX = polygon[v];
      if (polygon[v + 1] < minY) minY = polygon[v + 1];
      if (polygon[v + 1] > maxY) maxY = polygon[v + 1];
    }

    const neighbors = [...new Set(cell.tags.filter((t) => t >= 0))];
    pieces.push({
      id: i,
      polygon,
      seedX: seeds[i * 2],
      seedY: seeds[i * 2 + 1],
      neighbors,
      bboxX: minX,
      bboxY: minY,
      bboxW: maxX - minX,
      bboxH: maxY - minY,
    });
  }
  return pieces;
}

// ---------------------------------------------------------------------------
// Dev: expose intermediate generation data for the noise-layer overlay
// ---------------------------------------------------------------------------

export interface VoronoiDebugData {
  seeds: number[];
  rawCells: { pts: { x: number; y: number }[]; tags: number[] }[];
  /** Sample the edge-wobble simplex noise at a board-space point. */
  sampleNoise: (x: number, y: number) => number;
  /** Sample the tab-direction noise at a board-space edge midpoint. */
  sampleTabNoise: (x: number, y: number) => number;
  amplitude: number;
  minDist: number;
}

export function generateDebugData(
  roomSeed: number,
  width: number,
  height: number,
  pieceCount = 40,
): VoronoiDebugData {
  const rng = mulberry32(roomSeed);
  const noise2D = createNoise2D(mulberry32((roomSeed ^ 0x9e3779b9) >>> 0));
  const minDist = seedSpacing(width, height, pieceCount);
  const seeds = poissonDisk(rng, width, height, minDist);
  const amplitude = Math.min(NOISE_AMP, minDist * 0.25);
  const count = seeds.length / 2;
  const rawCells: { pts: { x: number; y: number }[]; tags: number[] }[] = [];
  for (let i = 0; i < count; i++) rawCells.push(computeCell(i, seeds, width, height));
  return {
    seeds,
    rawCells,
    sampleNoise: (x, y) => noise2D(x * NOISE_FREQ, y * NOISE_FREQ),
    sampleTabNoise: (x, y) => noise2D(x * 0.05 + 137.7, y * 0.05 - 91.3),
    amplitude,
    minDist,
  };
}

/**
 * Deterministic initial scatter: pieces ring the target area so the board
 * starts identical on the server and every client.
 */
export function scatterPositions(
  shapes: PieceShape[],
  roomSeed: number,
  width: number,
  height: number,
): { x: number; y: number }[] {
  const rng = mulberry32((roomSeed ^ 0x51ab) >>> 0);
  const cx = width / 2;
  const cy = height / 2;
  const diag = Math.sqrt(width * width + height * height);
  return shapes.map((s) => {
    const angle = rng() * Math.PI * 2;
    const radius = diag * 0.62 + rng() * diag * 0.25;
    return {
      x: cx + Math.cos(angle) * radius - s.bboxW / 2,
      y: cy + Math.sin(angle) * radius - s.bboxH / 2,
    };
  });
}
