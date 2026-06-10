// Room state: canonical piece positions, players, image. The server is the
// authority — clients send intent, the room validates and broadcasts.

import type { ServerWebSocket } from 'bun';
import {
  SNAP_DISTANCE,
  MAX_PLAYERS,
  type Player,
  type PieceState,
  type RoomImage,
  type ServerMessage,
  DEFAULT_PIECE_COUNT,
} from '../shared/protocol';
import { generatePieces, scatterPositions, seedSpacing, type PieceShape } from '../client/voronoi';
import type { WSData } from './types';

const PLAYER_COLORS = [
  '#ef4444', '#22c55e', '#eab308', '#3b82f6',
  '#f97316', '#a855f7', '#06b6d4', '#ec4899',
];

interface RoomPlayer {
  player: Player;
  ws: ServerWebSocket<WSData>;
}

export class Room {
  readonly id: string;
  readonly seed: number;
  readonly players = new Map<string, RoomPlayer>();
  readonly pieces = new Map<number, PieceState>();
  shapes: PieceShape[] = [];
  image: RoomImage | null = null;
  lastActivity = Date.now();
  solved = false;
  private snapDistance = SNAP_DISTANCE;

  constructor(id: string) {
    this.id = id;
    this.seed = (Math.random() * 0xffffffff) >>> 0;
  }

  touch(): void {
    this.lastActivity = Date.now();
  }

  broadcast(msg: ServerMessage, exceptPlayerId?: string): void {
    const data = JSON.stringify(msg);
    for (const { player, ws } of this.players.values()) {
      if (player.id === exceptPlayerId) continue;
      ws.send(data);
    }
  }

  addPlayer(ws: ServerWebSocket<WSData>, name: string): Player | null {
    if (this.players.size >= MAX_PLAYERS) return null;
    const used = new Set([...this.players.values()].map((p) => p.player.color));
    const color = PLAYER_COLORS.find((c) => !used.has(c)) ?? PLAYER_COLORS[0];
    const player: Player = { id: crypto.randomUUID(), name, color };
    this.players.set(player.id, { player, ws });
    this.touch();
    return player;
  }

  /** Removes the player and releases any piece they were holding. */
  removePlayer(playerId: string): void {
    this.players.delete(playerId);
    for (const piece of this.pieces.values()) {
      if (piece.heldBy === playerId) {
        piece.heldBy = null;
        this.broadcast({ type: 'pieceDropped', pieceId: piece.id, x: piece.x, y: piece.y });
      }
    }
    this.touch();
  }

  setImage(image: RoomImage): PieceState[] {
    this.image = image;
    // A fixed 20px radius is near-impossible to hit when zoomed out on a large
    // image — scale the magnet with piece size instead (~30% of seed spacing).
    this.snapDistance = Math.max(
      SNAP_DISTANCE,
      seedSpacing(image.width, image.height, DEFAULT_PIECE_COUNT) * 0.3,
    );
    this.shapes = generatePieces(this.seed, image.width, image.height, DEFAULT_PIECE_COUNT);
    const positions = scatterPositions(this.shapes, this.seed, image.width, image.height);
    this.pieces.clear();
    for (const shape of this.shapes) {
      this.pieces.set(shape.id, {
        id: shape.id,
        x: positions[shape.id].x,
        y: positions[shape.id].y,
        placed: false,
        heldBy: null,
      });
    }
    this.touch();
    return this.pieceList();
  }

  pieceList(): PieceState[] {
    return [...this.pieces.values()];
  }

  playerList(): Player[] {
    return [...this.players.values()].map((p) => p.player);
  }

  /** Returns true if the pickup succeeded; the piece is then locked to the player. */
  pickUp(playerId: string, pieceId: number): boolean {
    const piece = this.pieces.get(pieceId);
    if (!piece || piece.placed) return false;
    if (piece.heldBy !== null && piece.heldBy !== playerId) return false;
    piece.heldBy = playerId;
    this.touch();
    return true;
  }

  move(playerId: string, pieceId: number, x: number, y: number): boolean {
    const piece = this.pieces.get(pieceId);
    if (!piece || piece.placed || piece.heldBy !== playerId) return false;
    const [cx, cy] = this.clampToBoard(x, y);
    piece.x = cx;
    piece.y = cy;
    this.touch();
    return true;
  }

  /**
   * Release a piece. Snaps (and marks placed) when dropped within the room's
   * snap radius of its correct position; placed neighbors sit at their exact
   * correct positions, so this is equivalent to snapping relative to them.
   */
  place(
    playerId: string,
    pieceId: number,
    x: number,
    y: number,
  ): { snapped: boolean; x: number; y: number; solved: boolean } | null {
    const piece = this.pieces.get(pieceId);
    const shape = this.shapes[pieceId];
    if (!piece || !shape || piece.placed || piece.heldBy !== playerId) return null;
    piece.heldBy = null;
    this.touch();

    const dx = x - shape.bboxX;
    const dy = y - shape.bboxY;
    if (Math.sqrt(dx * dx + dy * dy) <= this.snapDistance) {
      piece.x = shape.bboxX;
      piece.y = shape.bboxY;
      piece.placed = true;
      const solved = [...this.pieces.values()].every((p) => p.placed);
      this.solved = solved;
      return { snapped: true, x: piece.x, y: piece.y, solved };
    }

    const [cx, cy] = this.clampToBoard(x, y);
    piece.x = cx;
    piece.y = cy;
    return { snapped: false, x: piece.x, y: piece.y, solved: false };
  }

  private clampToBoard(x: number, y: number): [number, number] {
    const w = this.image?.width ?? 1000;
    const h = this.image?.height ?? 1000;
    const margin = Math.sqrt(w * w + h * h) * 1.5;
    return [
      Math.max(-margin, Math.min(w + margin, x)),
      Math.max(-margin, Math.min(h + margin, y)),
    ];
  }
}
