// Piece rendering, hit testing, and snap/pulse effects on a full-screen canvas.

import type { Player, PieceState } from '../shared/protocol';
import type { Camera, RemoteCursor } from './types';
import type { PieceShape, VoronoiDebugData } from './voronoi';

const SPRITE_PAD = 3; // room for the edge stroke around each piece sprite
const PULSE_DURATION_MS = 450;

interface Pulse {
  x: number;
  y: number;
  start: number;
}

function pointInPolygon(px: number, py: number, poly: Float32Array): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1];
    const xj = poly[j], yj = poly[j + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

export class PuzzleView {
  readonly cam: Camera = { x: 0, y: 0, scale: 1 };
  selfId = '';
  debugOverlay = false;
  debugSliderT = 1; // 0–1 controlling which layers are visible

  shapes: PieceShape[] = [];
  readonly states = new Map<number, PieceState>();
  image: HTMLImageElement | null = null;
  boardW = 0;
  boardH = 0;

  private readonly ctx: CanvasRenderingContext2D;
  private sprites: HTMLCanvasElement[] = [];
  private paths: Path2D[] = [];
  private drawOrder: number[] = []; // loose pieces, back to front
  private placedOrder: number[] = []; // placed pieces in snap order
  private pulses: Pulse[] = [];
  private dpr = 1;
  private debugData: VoronoiDebugData | null = null;
  private noiseHeatmap: HTMLCanvasElement | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D not supported');
    this.ctx = ctx;
    this.resize();
  }

  resize(): void {
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = window.innerWidth * this.dpr;
    this.canvas.height = window.innerHeight * this.dpr;
  }

  setPuzzle(shapes: PieceShape[], image: HTMLImageElement, width: number, height: number): void {
    this.shapes = shapes;
    this.image = image;
    this.boardW = width;
    this.boardH = height;
    this.prerenderSprites();
    this.fitCamera();
  }

  setDebugData(data: VoronoiDebugData): void {
    this.debugData = data;
    this.noiseHeatmap = this.buildNoiseHeatmap(data.sampleNoise, this.boardW, this.boardH);
  }

  private buildNoiseHeatmap(
    sampleNoise: (x: number, y: number) => number,
    width: number,
    height: number,
  ): HTMLCanvasElement {
    const step = 4;
    const w = Math.ceil(width / step);
    const h = Math.ceil(height / step);
    const offscreen = document.createElement('canvas');
    offscreen.width = w;
    offscreen.height = h;
    const oc = offscreen.getContext('2d')!;
    const imgData = oc.createImageData(w, h);
    const { data } = imgData;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const v = sampleNoise(px * step, py * step); // returns [-1, 1]
        const t = (v + 1) / 2;
        // blue (cold) → white (zero) → red (warm)
        const r = t >= 0.5 ? 255 : Math.round(t * 2 * 255);
        const g = Math.round((1 - Math.abs(v)) * 255);
        const b = t <= 0.5 ? 255 : Math.round((1 - t) * 2 * 255);
        const idx = (py * w + px) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 200;
      }
    }
    oc.putImageData(imgData, 0, 0);
    return offscreen;
  }

  private drawDebugOverlay(): void {
    if (!this.debugData) return;
    const { ctx, cam } = this;
    const { seeds, rawCells, sampleTabNoise, minDist } = this.debugData;

    // Per-layer alpha driven by the slider (each layer occupies one third of the range).
    const t = this.debugSliderT;
    const fade = (lo: number, hi: number) => Math.min(1, Math.max(0, (t - lo) / (hi - lo)));
    const noiseA    = fade(0,   1/3);
    const voronoiA  = fade(1/3, 2/3);
    const seedA     = fade(2/3, 1);

    // Layer 1: simplex noise heatmap
    if (this.noiseHeatmap && noiseA > 0) {
      ctx.globalAlpha = 0.38 * noiseA;
      ctx.drawImage(this.noiseHeatmap, 0, 0, this.boardW, this.boardH);
      ctx.globalAlpha = 1;
    }

    // Layer 2: raw Voronoi cell boundaries + tab direction arrows
    if (voronoiA > 0) {
      ctx.save();
      ctx.globalAlpha = voronoiA;
      ctx.setLineDash([6 / cam.scale, 3 / cam.scale]);
      ctx.strokeStyle = 'rgba(0, 230, 200, 0.85)';
      ctx.lineWidth = 1.5 / cam.scale;
      for (const cell of rawCells) {
        if (!cell.pts.length) continue;
        ctx.beginPath();
        ctx.moveTo(cell.pts[0].x, cell.pts[0].y);
        for (let i = 1; i < cell.pts.length; i++) ctx.lineTo(cell.pts[i].x, cell.pts[i].y);
        ctx.closePath();
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.lineWidth = 2 / cam.scale;
      for (const cell of rawCells) {
        for (let i = 0; i < cell.pts.length; i++) {
          if (cell.tags[i] < 0) continue;
          const a = cell.pts[i];
          const b = cell.pts[(i + 1) % cell.pts.length];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.sqrt(dx * dx + dy * dy);
          if (len < 40) continue; // TAB_MIN_EDGE
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          const side = sampleTabNoise(mx, my) >= 0 ? 1 : -1;
          const nx = (-dy / len) * side;
          const ny = (dx / len) * side;
          ctx.beginPath();
          ctx.moveTo(mx, my);
          ctx.lineTo(mx + nx * minDist * 0.12, my + ny * minDist * 0.12);
          ctx.strokeStyle = side > 0 ? 'rgba(255, 200, 50, 0.9)' : 'rgba(180, 100, 255, 0.9)';
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // Layer 3: Poisson disk seed points
    if (seedA > 0) {
      ctx.save();
      ctx.globalAlpha = seedA;
      const r = 5 / cam.scale;
      for (let i = 0; i < seeds.length; i += 2) {
        ctx.beginPath();
        ctx.arc(seeds[i], seeds[i + 1], r, 0, Math.PI * 2);
        ctx.fillStyle = '#ffdd00';
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.8)';
        ctx.lineWidth = 1 / cam.scale;
        ctx.stroke();
      }
      ctx.restore();
    }

    // Screen-space legend: each row dims when its layer isn't yet visible.
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const lw = 230;
    const lh = 138;
    const lx = 12;
    const ly = window.innerHeight - lh - 12;
    const col1 = lx + 10;
    const col2 = lx + 36;
    const rowH = 22;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.fillRect(lx, ly, lw, lh);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    ctx.strokeRect(lx + 0.5, ly + 0.5, lw - 1, lh - 1);

    ctx.font = 'bold 11px monospace';
    ctx.fillStyle = '#00ffcc';
    ctx.fillText('DEV: NOISE LAYERS', col1, ly + 18);
    ctx.font = '10px monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.fillText('[ ` ] toggle', lx + lw - 72, ly + 18);

    // Row 1 — noise heatmap
    const r1y = ly + 18 + rowH;
    ctx.globalAlpha = 0.25 + 0.75 * noiseA;
    const grad = ctx.createLinearGradient(col1, 0, col1 + 22, 0);
    grad.addColorStop(0, '#0066ff');
    grad.addColorStop(0.5, '#ffffff');
    grad.addColorStop(1, '#ff3300');
    ctx.fillStyle = grad;
    ctx.fillRect(col1, r1y - 9, 22, 10);
    ctx.strokeStyle = 'rgba(255,255,255,0.3)';
    ctx.lineWidth = 0.5;
    ctx.strokeRect(col1, r1y - 9, 22, 10);
    ctx.font = '11px monospace';
    ctx.fillStyle = '#aaf0ff';
    ctx.fillText('simplex noise field', col2, r1y);
    ctx.font = '9px monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText('edge wobble amplitude', col2, r1y + 11);

    // Row 2 — voronoi cells
    const r2y = r1y + rowH + 8;
    ctx.globalAlpha = 0.25 + 0.75 * voronoiA;
    ctx.beginPath();
    ctx.setLineDash([4, 2]);
    ctx.strokeStyle = 'rgba(0, 230, 200, 0.85)';
    ctx.lineWidth = 1.5;
    ctx.moveTo(col1, r2y - 4);
    ctx.lineTo(col1 + 22, r2y - 4);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = '11px monospace';
    ctx.fillStyle = 'rgba(0, 230, 200, 0.9)';
    ctx.fillText('raw voronoi cells', col2, r2y);
    ctx.font = '9px monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText('pre-perturbation boundaries', col2, r2y + 11);

    // Row 3 — seeds
    const r3y = r2y + rowH + 8;
    ctx.globalAlpha = 0.25 + 0.75 * seedA;
    ctx.beginPath();
    ctx.arc(col1 + 11, r3y - 4, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#ffdd00';
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.font = '11px monospace';
    ctx.fillStyle = '#ffdd00';
    ctx.fillText('poisson disk seeds', col2, r3y);
    ctx.font = '9px monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText('voronoi cell centers', col2, r3y + 11);

    ctx.globalAlpha = 1;
    ctx.restore();
  }

  setStates(pieces: PieceState[]): void {
    this.states.clear();
    this.placedOrder = [];
    this.drawOrder = [];
    for (const piece of pieces) {
      this.states.set(piece.id, piece);
      if (piece.placed) this.placedOrder.push(piece.id);
      else this.drawOrder.push(piece.id);
    }
  }

  bringToFront(pieceId: number): void {
    const idx = this.drawOrder.indexOf(pieceId);
    if (idx >= 0) {
      this.drawOrder.splice(idx, 1);
      this.drawOrder.push(pieceId);
    }
  }

  markPlaced(pieceId: number, x: number, y: number): void {
    const state = this.states.get(pieceId);
    const shape = this.shapes[pieceId];
    if (!state) return;
    state.x = x;
    state.y = y;
    state.placed = true;
    state.heldBy = null;
    const idx = this.drawOrder.indexOf(pieceId);
    if (idx >= 0) this.drawOrder.splice(idx, 1);
    this.placedOrder.push(pieceId);
    if (shape) {
      this.pulses.push({
        x: shape.bboxX + shape.bboxW / 2,
        y: shape.bboxY + shape.bboxH / 2,
        start: performance.now(),
      });
    }
  }

  placedCount(): number {
    return this.placedOrder.length;
  }

  // --- coordinate transforms ---

  screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return { x: this.cam.x + sx / this.cam.scale, y: this.cam.y + sy / this.cam.scale };
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    const before = this.screenToWorld(sx, sy);
    this.cam.scale = Math.min(4, Math.max(0.05, this.cam.scale * factor));
    const after = this.screenToWorld(sx, sy);
    this.cam.x += before.x - after.x;
    this.cam.y += before.y - after.y;
  }

  private fitCamera(): void {
    const diag = Math.sqrt(this.boardW ** 2 + this.boardH ** 2);
    const extent = diag * 1.95; // covers the scatter ring around the target
    this.cam.scale = Math.min(window.innerWidth, window.innerHeight) / extent;
    this.cam.x = this.boardW / 2 - window.innerWidth / this.cam.scale / 2;
    this.cam.y = this.boardH / 2 - window.innerHeight / this.cam.scale / 2;
  }

  // --- hit testing ---

  /** Topmost loose piece under the world point that nobody else is holding. */
  hitTest(wx: number, wy: number): number | null {
    for (let i = this.drawOrder.length - 1; i >= 0; i--) {
      const id = this.drawOrder[i];
      const state = this.states.get(id);
      const shape = this.shapes[id];
      if (!state || !shape || state.placed) continue;
      if (state.heldBy !== null && state.heldBy !== this.selfId) continue;
      const lx = wx - (state.x - shape.bboxX);
      const ly = wy - (state.y - shape.bboxY);
      if (
        lx >= shape.bboxX && lx <= shape.bboxX + shape.bboxW &&
        ly >= shape.bboxY && ly <= shape.bboxY + shape.bboxH &&
        pointInPolygon(lx, ly, shape.polygon)
      ) {
        return id;
      }
    }
    return null;
  }

  // --- rendering ---

  private prerenderSprites(): void {
    this.sprites = [];
    this.paths = [];
    if (!this.image) return;
    for (const shape of this.shapes) {
      const path = new Path2D();
      for (let v = 0; v < shape.polygon.length; v += 2) {
        if (v === 0) path.moveTo(shape.polygon[v], shape.polygon[v + 1]);
        else path.lineTo(shape.polygon[v], shape.polygon[v + 1]);
      }
      path.closePath();
      this.paths.push(path);

      const sprite = document.createElement('canvas');
      sprite.width = Math.ceil(shape.bboxW) + SPRITE_PAD * 2;
      sprite.height = Math.ceil(shape.bboxH) + SPRITE_PAD * 2;
      const sctx = sprite.getContext('2d')!;
      sctx.translate(SPRITE_PAD - shape.bboxX, SPRITE_PAD - shape.bboxY);
      sctx.save();
      sctx.clip(path);
      sctx.drawImage(this.image, 0, 0, this.boardW, this.boardH);
      sctx.restore();
      sctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
      sctx.lineWidth = 1.5;
      sctx.stroke(path);
      this.sprites.push(sprite);
    }
  }

  private drawPiece(id: number, outlineColor?: string): void {
    const state = this.states.get(id);
    const shape = this.shapes[id];
    const sprite = this.sprites[id];
    if (!state || !shape || !sprite) return;
    this.ctx.drawImage(sprite, state.x - SPRITE_PAD, state.y - SPRITE_PAD);
    if (outlineColor) {
      this.ctx.save();
      this.ctx.translate(state.x - shape.bboxX, state.y - shape.bboxY);
      this.ctx.strokeStyle = outlineColor;
      this.ctx.lineWidth = 3 / this.cam.scale;
      this.ctx.stroke(this.paths[id]);
      this.ctx.restore();
    }
  }

  render(players: Map<string, Player>, cursors: Map<string, RemoteCursor>, localDragId: number | null): void {
    const ctx = this.ctx;
    const { cam, dpr } = this;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#1d1f2b';
    ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);

    if (!this.image) return;

    ctx.scale(cam.scale, cam.scale);
    ctx.translate(-cam.x, -cam.y);

    // 1. Board background: target area with a faint ghost of the image.
    ctx.fillStyle = '#262936';
    ctx.fillRect(0, 0, this.boardW, this.boardH);
    ctx.globalAlpha = 0.1;
    ctx.drawImage(this.image, 0, 0, this.boardW, this.boardH);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 2 / cam.scale;
    ctx.strokeRect(0, 0, this.boardW, this.boardH);

    // 2. Placed pieces in snap order.
    for (const id of this.placedOrder) this.drawPiece(id);

    // 3. Loose pieces, then remote-held pieces with the holder's color.
    const remoteHeld: { id: number; color: string }[] = [];
    for (const id of this.drawOrder) {
      const state = this.states.get(id);
      if (!state) continue;
      if (id === localDragId) continue;
      if (state.heldBy && state.heldBy !== this.selfId) {
        remoteHeld.push({ id, color: players.get(state.heldBy)?.color ?? '#ffffff' });
        continue;
      }
      this.drawPiece(id);
    }
    for (const { id, color } of remoteHeld) this.drawPiece(id, color);

    // 4. The locally dragged piece on top of everything.
    if (localDragId !== null) {
      this.drawPiece(localDragId, players.get(this.selfId)?.color);
    }

    // Snap pulses.
    const now = performance.now();
    this.pulses = this.pulses.filter((p) => now - p.start < PULSE_DURATION_MS);
    for (const pulse of this.pulses) {
      const t = (now - pulse.start) / PULSE_DURATION_MS;
      ctx.beginPath();
      ctx.arc(pulse.x, pulse.y, 10 + t * 50, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255, 255, 255, ${(1 - t) * 0.8})`;
      ctx.lineWidth = 3 / cam.scale;
      ctx.stroke();
    }

    // Dev: noise layer overlay (toggle with backtick).
    if (this.debugOverlay) this.drawDebugOverlay();

    // 5. Remote player cursors.
    for (const [playerId, cursor] of cursors) {
      const player = players.get(playerId);
      if (!player || playerId === this.selfId) continue;
      this.drawCursor(cursor.x, cursor.y, player);
    }
  }

  private drawCursor(x: number, y: number, player: Player): void {
    const ctx = this.ctx;
    const s = 14 / this.cam.scale;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + s * 0.4, y + s * 1.1);
    ctx.lineTo(x + s * 0.75, y + s * 0.75);
    ctx.closePath();
    ctx.fillStyle = player.color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
    ctx.lineWidth = 1 / this.cam.scale;
    ctx.stroke();
    ctx.font = `${12 / this.cam.scale}px system-ui, sans-serif`;
    ctx.fillStyle = player.color;
    ctx.fillText(player.name, x + s * 0.9, y + s * 1.4);
  }
}
