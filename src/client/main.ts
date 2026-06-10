// Entry point: canvas setup, WebSocket connection, input handling, HUD.

import {
  DEFAULT_PIECE_COUNT,
  MAX_IMAGE_BYTES,
  type ClientMessage,
  type Player,
  type RoomImage,
  type ServerMessage,
} from '../shared/protocol';
import { PuzzleView } from './puzzle';
import type { DragState, RemoteCursor } from './types';
import { generatePieces, generateDebugData } from './voronoi';

// --- room id from URL (server also redirects, this is a client-side guard) ---

const params = new URLSearchParams(location.search);
const roomId = params.get('room');
if (!roomId) {
  location.replace(`/?room=${Math.random().toString(36).slice(2, 10)}`);
  throw new Error('redirecting to a fresh room');
}

// --- DOM ---

const canvas = document.getElementById('board') as HTMLCanvasElement;
const hudRoomLink = document.getElementById('roomLink')!;
const hudPlayers = document.getElementById('players')!;
const hudCounter = document.getElementById('counter')!;
const uploadBtn = document.getElementById('uploadBtn') as HTMLButtonElement;
const fileInput = document.getElementById('fileInput') as HTMLInputElement;
const solvedOverlay = document.getElementById('solved')!;
const toast = document.getElementById('toast')!;
const devPanel = document.getElementById('devPanel')!;
const devSlider = document.getElementById('devSlider') as HTMLInputElement;
const devStage = document.getElementById('devStage')!;

const view = new PuzzleView(canvas);

// --- state ---

const players = new Map<string, Player>();
const cursors = new Map<string, RemoteCursor>();
let roomSeed = 0;
let drag: DragState | null = null;
let totalPieces = 0;

const ADJECTIVES = ['Swift', 'Clever', 'Cosmic', 'Mellow', 'Brave', 'Sunny', 'Quiet', 'Wild'];
const ANIMALS = ['Otter', 'Falcon', 'Panda', 'Lynx', 'Dolphin', 'Badger', 'Heron', 'Fox'];
const playerName =
  localStorage.getItem('puzzleName') ??
  `${ADJECTIVES[(Math.random() * ADJECTIVES.length) | 0]} ${ANIMALS[(Math.random() * ANIMALS.length) | 0]}`;
localStorage.setItem('puzzleName', playerName);

// --- WebSocket ---

const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
const ws = new WebSocket(`${wsProto}://${location.host}/ws`);

function send(msg: ClientMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

ws.onopen = () => send({ type: 'join', roomId, playerName });
ws.onclose = () => showToast('Disconnected — refresh to rejoin', 0);
ws.onmessage = (event) => handleServerMessage(JSON.parse(event.data) as ServerMessage);

function handleServerMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case 'init': {
      view.selfId = msg.selfId;
      roomSeed = msg.roomSeed;
      players.clear();
      for (const player of msg.players) players.set(player.id, player);
      view.setStates(msg.pieces);
      totalPieces = msg.pieces.length;
      if (msg.image) loadPuzzle(msg.image);
      else uploadBtn.hidden = false;
      updateHud();
      break;
    }
    case 'playerJoined':
      players.set(msg.player.id, msg.player);
      updateHud();
      break;
    case 'playerLeft':
      players.delete(msg.playerId);
      cursors.delete(msg.playerId);
      updateHud();
      break;
    case 'imageSet':
      view.setStates(msg.pieces);
      totalPieces = msg.pieces.length;
      loadPuzzle(msg.image);
      break;
    case 'piecePickedUp': {
      const state = view.states.get(msg.pieceId);
      if (state) state.heldBy = msg.byPlayerId;
      view.bringToFront(msg.pieceId);
      // Someone else won the race for a piece we were optimistically dragging.
      if (drag?.pieceId === msg.pieceId && msg.byPlayerId !== view.selfId) drag = null;
      break;
    }
    case 'pieceMoved': {
      const state = view.states.get(msg.pieceId);
      if (state && drag?.pieceId !== msg.pieceId) {
        state.x = msg.x;
        state.y = msg.y;
      }
      break;
    }
    case 'pieceDropped': {
      const state = view.states.get(msg.pieceId);
      if (state) {
        state.heldBy = null;
        if (drag?.pieceId !== msg.pieceId) {
          state.x = msg.x;
          state.y = msg.y;
        }
      }
      break;
    }
    case 'piecePlaced':
      if (drag?.pieceId === msg.pieceId) drag = null;
      view.markPlaced(msg.pieceId, msg.x, msg.y);
      updateHud();
      break;
    case 'cursor':
      cursors.set(msg.playerId, { x: msg.x, y: msg.y });
      break;
    case 'solved':
      solvedOverlay.hidden = false;
      break;
    case 'error':
      showToast(msg.message, 4000);
      break;
  }
}

// --- puzzle setup ---

function loadPuzzle(image: RoomImage): void {
  uploadBtn.hidden = true;
  const img = new Image();
  img.onload = () => {
    const shapes = generatePieces(roomSeed, image.width, image.height, DEFAULT_PIECE_COUNT);
    view.setPuzzle(shapes, img, image.width, image.height);
    view.setDebugData(generateDebugData(roomSeed, image.width, image.height, DEFAULT_PIECE_COUNT));
    updateHud();
  };
  img.src = image.dataUrl;
}

// --- image upload ---

uploadBtn.onclick = () => fileInput.click();
fileInput.onchange = () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  if (file.size > MAX_IMAGE_BYTES) {
    showToast('Image too large — must be under 5MB', 4000);
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = reader.result as string;
    const probe = new Image();
    probe.onload = () =>
      send({ type: 'uploadImage', dataUrl, width: probe.naturalWidth, height: probe.naturalHeight });
    probe.onerror = () => showToast('Could not read that image', 4000);
    probe.src = dataUrl;
  };
  reader.readAsDataURL(file);
};

// --- input: drag pieces, pan, pinch zoom, wheel zoom ---

const pointers = new Map<number, { x: number; y: number }>();
let panPointer: number | null = null;
let pinchDist = 0;
let lastMoveSent = 0;
let lastCursorSent = 0;
let lastCursorPos = { x: -1e9, y: -1e9 };

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2 && !drag) {
    // second finger: switch from pan to pinch
    panPointer = null;
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    return;
  }
  if (pointers.size > 1) return;

  const world = view.screenToWorld(e.clientX, e.clientY);
  const pieceId = view.hitTest(world.x, world.y);
  if (pieceId !== null) {
    const state = view.states.get(pieceId)!;
    drag = {
      pieceId,
      offsetX: world.x - state.x,
      offsetY: world.y - state.y,
      pointerId: e.pointerId,
    };
    state.heldBy = view.selfId;
    view.bringToFront(pieceId);
    send({ type: 'pickUp', pieceId });
  } else {
    panPointer = e.pointerId;
  }
});

canvas.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (prev) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2 && !drag) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinchDist > 0) {
      view.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, dist / pinchDist);
    }
    pinchDist = dist;
    return;
  }

  const world = view.screenToWorld(e.clientX, e.clientY);
  const now = performance.now();

  if (drag && e.pointerId === drag.pointerId) {
    const state = view.states.get(drag.pieceId);
    if (state) {
      state.x = world.x - drag.offsetX;
      state.y = world.y - drag.offsetY;
      if (now - lastMoveSent > 33) {
        lastMoveSent = now;
        send({ type: 'move', pieceId: drag.pieceId, x: state.x, y: state.y });
      }
    }
  } else if (panPointer === e.pointerId && prev) {
    view.cam.x -= (e.clientX - prev.x) / view.cam.scale;
    view.cam.y -= (e.clientY - prev.y) / view.cam.scale;
  }

  // Cursor broadcast: max 20/sec and only when moved more than 2px.
  if (now - lastCursorSent > 50) {
    const moved = Math.hypot(
      (world.x - lastCursorPos.x) * view.cam.scale,
      (world.y - lastCursorPos.y) * view.cam.scale,
    );
    if (moved > 2) {
      lastCursorSent = now;
      lastCursorPos = world;
      send({ type: 'cursor', x: world.x, y: world.y });
    }
  }
});

function endPointer(e: PointerEvent): void {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchDist = 0;
  if (panPointer === e.pointerId) panPointer = null;
  if (drag && e.pointerId === drag.pointerId) {
    const state = view.states.get(drag.pieceId);
    if (state) {
      send({ type: 'place', pieceId: drag.pieceId, x: state.x, y: state.y });
      state.heldBy = null;
    }
    drag = null;
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    view.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015));
  },
  { passive: false },
);

window.addEventListener('resize', () => view.resize());

const STAGE_LABELS = [
  'drag to reveal layers',
  'layer 1: simplex noise field',
  'layer 2: voronoi cells',
  'layer 3: poisson disk seeds',
];

function updateDevStage(t: number): void {
  const idx = t <= 0 ? 0 : t < 1/3 ? 1 : t < 2/3 ? 2 : 3;
  devStage.textContent = STAGE_LABELS[idx];
}

devSlider.addEventListener('input', () => {
  const t = parseInt(devSlider.value) / 100;
  view.debugSliderT = t;
  updateDevStage(t);
});

window.addEventListener('keydown', (e) => {
  if (e.key === '`') {
    view.debugOverlay = !view.debugOverlay;
    devPanel.hidden = !view.debugOverlay;
    if (view.debugOverlay) updateDevStage(parseInt(devSlider.value) / 100);
  }
});

// --- HUD ---

hudRoomLink.textContent = `room: ${roomId} ⧉`;
hudRoomLink.onclick = () => {
  navigator.clipboard.writeText(location.href).then(() => showToast('Link copied!', 1500));
};

function updateHud(): void {
  hudPlayers.innerHTML = '';
  for (const player of players.values()) {
    const el = document.createElement('div');
    el.className = 'player';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = player.color;
    el.append(dot, player.name + (player.id === view.selfId ? ' (you)' : ''));
    hudPlayers.append(el);
  }
  hudCounter.textContent = totalPieces > 0 ? `${view.placedCount()} / ${totalPieces} placed` : 'waiting for an image…';
}

let toastTimer = 0;
function showToast(message: string, durationMs: number): void {
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  if (durationMs > 0) {
    toastTimer = setTimeout(() => (toast.hidden = true), durationMs) as unknown as number;
  }
}

// --- render loop ---

function frame(): void {
  view.render(players, cursors, drag?.pieceId ?? null);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
