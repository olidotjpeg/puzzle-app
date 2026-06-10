// Server-side types. Protocol types live in src/shared/protocol.ts.

export type {
  ClientMessage,
  ServerMessage,
  Player,
  PieceState,
  RoomImage,
} from '../shared/protocol';

/** Per-connection data attached to each WebSocket at upgrade time. */
export interface WSData {
  roomId: string | null;
  playerId: string | null;
}

export const ROOM_TTL_MS = 2 * 60 * 60 * 1000; // rooms expire after 2h idle
export const ROOM_SWEEP_INTERVAL_MS = 60 * 1000;
