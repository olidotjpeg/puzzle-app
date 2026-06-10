// Piece rendering, hit testing, and snap/pulse effects on a full-screen canvas.

import type { Player, PieceState } from '../shared/protocol';
import type { Camera, RemoteCursor } from './types';
import type { PieceShape } from './voronoi';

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
