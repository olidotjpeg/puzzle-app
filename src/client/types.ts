// Client-side types. Protocol types live in src/shared/protocol.ts.

export type {
  ClientMessage,
  ServerMessage,
  Player,
  PieceState,
  RoomImage,
} from '../shared/protocol';

export type { PieceShape } from './voronoi';

export interface Camera {
  /** World coordinates of the top-left of the viewport. */
  x: number;
  y: number;
  scale: number;
}

export interface RemoteCursor {
  x: number;
  y: number;
}

export interface DragState {
  pieceId: number;
  /** Offset from the pointer to the piece origin, in world coordinates. */
  offsetX: number;
  offsetY: number;
  pointerId: number;
}
