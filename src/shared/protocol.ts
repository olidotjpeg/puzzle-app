// WebSocket protocol shared between client and server.
// All messages are JSON-serialized discriminated unions.

export interface Player {
  id: string;
  name: string;
  color: string;
}

export interface PieceState {
  id: number;
  /** Current position of the piece's bounding-box origin in board coordinates. */
  x: number;
  y: number;
  placed: boolean;
  heldBy: string | null;
}

export interface RoomImage {
  dataUrl: string;
  width: number;
  height: number;
}

export type ClientMessage =
  | { type: 'join'; roomId: string; playerName: string }
  | { type: 'pickUp'; pieceId: number }
  | { type: 'move'; pieceId: number; x: number; y: number }
  | { type: 'place'; pieceId: number; x: number; y: number }
  | { type: 'cursor'; x: number; y: number }
  | { type: 'uploadImage'; dataUrl: string; width: number; height: number };

export type ServerMessage =
  | {
      type: 'init';
      selfId: string;
      roomSeed: number;
      pieces: PieceState[];
      players: Player[];
      image: RoomImage | null;
    }
  | { type: 'playerJoined'; player: Player }
  | { type: 'playerLeft'; playerId: string }
  | { type: 'imageSet'; image: RoomImage; pieces: PieceState[] }
  | { type: 'piecePickedUp'; pieceId: number; byPlayerId: string }
  | { type: 'pieceMoved'; pieceId: number; x: number; y: number; byPlayerId: string }
  | { type: 'pieceDropped'; pieceId: number; x: number; y: number }
  | { type: 'piecePlaced'; pieceId: number; x: number; y: number }
  | { type: 'cursor'; playerId: string; x: number; y: number }
  | { type: 'error'; message: string }
  | { type: 'solved' };

export const SNAP_DISTANCE = 20;
export const MAX_PLAYERS = 8;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_PIECE_COUNT = 40;
