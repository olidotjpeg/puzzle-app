// Bun server: serves static files and handles WebSocket upgrades on one port.

import type { ServerWebSocket } from 'bun';
import { MAX_IMAGE_BYTES, MAX_PLAYERS, type ClientMessage, type ServerMessage } from '../shared/protocol';
import { Room } from './room';
import { ROOM_SWEEP_INTERVAL_MS, ROOM_TTL_MS, type WSData } from './types';

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_DIR = new URL('../../public/', import.meta.url).pathname;

const rooms = new Map<string, Room>();

function randomRoomId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function send(ws: ServerWebSocket<WSData>, msg: ServerMessage): void {
  ws.send(JSON.stringify(msg));
}

function handleJoin(ws: ServerWebSocket<WSData>, msg: Extract<ClientMessage, { type: 'join' }>): void {
  if (ws.data.playerId) return; // already joined
  const roomId = String(msg.roomId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  const name = String(msg.playerName).trim().slice(0, 24) || 'Anonymous';
  if (!roomId) {
    send(ws, { type: 'error', message: 'Invalid room id' });
    ws.close();
    return;
  }

  let room = rooms.get(roomId);
  if (!room) {
    room = new Room(roomId);
    rooms.set(roomId, room);
  }

  const player = room.addPlayer(ws, name);
  if (!player) {
    send(ws, { type: 'error', message: `Room is full (max ${MAX_PLAYERS} players)` });
    ws.close();
    return;
  }

  ws.data.roomId = roomId;
  ws.data.playerId = player.id;
  send(ws, {
    type: 'init',
    selfId: player.id,
    roomSeed: room.seed,
    pieces: room.pieceList(),
    players: room.playerList(),
    image: room.image,
  });
  room.broadcast({ type: 'playerJoined', player }, player.id);
}

function handleMessage(ws: ServerWebSocket<WSData>, raw: string | Buffer): void {
  let msg: ClientMessage;
  try {
    msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'join') {
    handleJoin(ws, msg);
    return;
  }

  const { roomId, playerId } = ws.data;
  if (!roomId || !playerId) return;
  const room = rooms.get(roomId);
  if (!room) return;

  switch (msg.type) {
    case 'pickUp': {
      if (room.pickUp(playerId, msg.pieceId)) {
        room.broadcast({ type: 'piecePickedUp', pieceId: msg.pieceId, byPlayerId: playerId });
      } else {
        // Tell the requester who actually holds it so they cancel their drag.
        const holder = room.pieces.get(msg.pieceId)?.heldBy;
        if (holder && holder !== playerId) {
          send(ws, { type: 'piecePickedUp', pieceId: msg.pieceId, byPlayerId: holder });
        }
      }
      break;
    }
    case 'move': {
      if (room.move(playerId, msg.pieceId, msg.x, msg.y)) {
        const piece = room.pieces.get(msg.pieceId)!;
        room.broadcast(
          { type: 'pieceMoved', pieceId: msg.pieceId, x: piece.x, y: piece.y, byPlayerId: playerId },
          playerId,
        );
      }
      break;
    }
    case 'place': {
      const result = room.place(playerId, msg.pieceId, msg.x, msg.y);
      if (!result) break;
      if (result.snapped) {
        room.broadcast({ type: 'piecePlaced', pieceId: msg.pieceId, x: result.x, y: result.y });
        if (result.solved) room.broadcast({ type: 'solved' });
      } else {
        room.broadcast({ type: 'pieceDropped', pieceId: msg.pieceId, x: result.x, y: result.y });
      }
      break;
    }
    case 'cursor': {
      if (typeof msg.x !== 'number' || typeof msg.y !== 'number') break;
      room.touch();
      room.broadcast({ type: 'cursor', playerId, x: msg.x, y: msg.y }, playerId);
      break;
    }
    case 'uploadImage': {
      if (room.image) {
        send(ws, { type: 'error', message: 'This room already has an image' });
        break;
      }
      const { dataUrl, width, height } = msg;
      const validDims =
        Number.isInteger(width) && Number.isInteger(height) &&
        width >= 64 && width <= 8192 && height >= 64 && height <= 8192;
      // base64 inflates ~4/3, so cap the data URL length accordingly.
      const validData =
        typeof dataUrl === 'string' &&
        dataUrl.startsWith('data:image/') &&
        dataUrl.length <= (MAX_IMAGE_BYTES * 4) / 3 + 1024;
      if (!validDims || !validData) {
        send(ws, { type: 'error', message: 'Invalid image (must be an image under 5MB)' });
        break;
      }
      const pieces = room.setImage({ dataUrl, width, height });
      room.broadcast({ type: 'imageSet', image: room.image!, pieces });
      break;
    }
  }
}

function handleClose(ws: ServerWebSocket<WSData>): void {
  const { roomId, playerId } = ws.data;
  if (!roomId || !playerId) return;
  const room = rooms.get(roomId);
  if (!room) return;
  room.removePlayer(playerId);
  room.broadcast({ type: 'playerLeft', playerId });
}

// Expire rooms after 2h of inactivity.
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (now - room.lastActivity > ROOM_TTL_MS) {
      for (const { ws } of room.players.values()) ws.close();
      rooms.delete(id);
    }
  }
}, ROOM_SWEEP_INTERVAL_MS);

const server = Bun.serve<WSData, never>({
  port: PORT,
  fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === '/ws') {
      if (server.upgrade(req, { data: { roomId: null, playerId: null } })) return;
      return new Response('WebSocket upgrade failed', { status: 400 });
    }

    if (url.pathname === '/') {
      if (!url.searchParams.get('room')) {
        return Response.redirect(`/?room=${randomRoomId()}`, 302);
      }
      return new Response(Bun.file(PUBLIC_DIR + 'index.html'));
    }

    if (url.pathname === '/bundle.js') {
      return new Response(Bun.file(PUBLIC_DIR + 'bundle.js'));
    }

    return new Response('Not found', { status: 404 });
  },
  websocket: {
    maxPayloadLength: 8 * 1024 * 1024, // headroom for 5MB images as base64
    idleTimeout: 240,
    message: handleMessage,
    close: handleClose,
  },
});

console.log(`Puzzle server running on http://localhost:${server.port}`);
