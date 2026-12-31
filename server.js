import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  ALL_TILES,
  BOT_NAMES,
  getTile,
  sortTileIds,
  evaluateHand,
  chooseBotDiscard,
} from './src/gameEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);

const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp({ projectId: firebaseConfig.projectId });
const adminAuth = getAuth(adminApp);
const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const app = express();
app.use(express.json({ limit: '64kb' }));

// Allow same-origin and GitHub Pages origin (williamwwlww.github.io)
const ALLOWED_ORIGINS = new Set([
  'https://williamwwlww.github.io',
  'http://localhost:8080',
]);

app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.has(origin) || origin.endsWith('.run.app') || origin.endsWith('.cloud.run'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required. Please sign in with Google.' });
  }
  const idToken = header.slice('Bearer '.length).trim();
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired sign-in token.' });
  }
}

function sanitizeDisplayName(raw, fallback = 'Player') {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t<>]/g, '')
    .trim()
    .slice(0, 20);
  return cleaned || fallback;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function shuffleDeck() {
  const ids = ALL_TILES.map((t) => t.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids;
}

function handDocRef(roomCode, uid) {
  return db.collection('roomHands').doc(`${roomCode}_${uid}`);
}

/**
 * Initializes a fresh round inside an active Firestore transaction.
 */
function setupRoundState(room, secret, isFirstRound) {
  const now = Date.now();
  const deck = shuffleDeck();
  const numPlayers = room.players.length;

  room.dealerIndex = isFirstRound ? 0 : (room.dealerIndex + 1) % numPlayers;
  room.roundNumber = isFirstRound ? 1 : room.roundNumber + 1;
  room.turnIndex = room.dealerIndex;
  room.phase = 'playing';
  room.lastDiscard = null;
  room.ronPendingCount = 0;
  room.roundResult = null;
  room.updatedAt = now;

  const humanHands = new Map();
  secret.botHands = {};
  secret.ronCandidates = [];

  room.players.forEach((p, idx) => {
    if (isFirstRound) {
      p.score = 40;
    }
    p.discards = [];
    const dealt = sortTileIds(deck.splice(0, 5));
    p.handCount = 5;
    if (p.isBot) {
      secret.botHands[p.uid] = dealt;
    } else {
      humanHands.set(p.uid, {
        hand: dealt,
        drawnTileId: -1,
      });
    }
  });

  // Flip Dora onto Dealer marker, then Dealer draws 6th tile
  room.doraTileId = deck.pop();
  const firstDraw = deck.pop();
  const dealer = room.players[room.dealerIndex];
  dealer.handCount = 6;
  if (dealer.isBot) {
    secret.botHands[dealer.uid].push(firstDraw);
  } else {
    const h = humanHands.get(dealer.uid);
    h.hand = [...h.hand, firstDraw];
    h.drawnTileId = firstDraw;
  }

  secret.wall = deck;
  secret.updatedAt = now;
  room.wallCount = deck.length;

  const handDocs = [];
  for (const [uid, h] of humanHands.entries()) {
    handDocs.push({
      uid,
      data: {
        roomCode: room.roomCode,
        ownerId: uid,
        hand: h.hand,
        drawnTileId: h.drawnTileId,
        canRon: false,
        ronScore: 0,
        ronDecision: 'none',
        updatedAt: now,
      },
    });
  }

  return handDocs;
}

/**
 * Helper to fetch all human hand documents for a room inside a transaction.
 */
async function loadHumanHandsInTx(tx, room) {
  const map = new Map();
  for (const p of room.players) {
    if (!p.isBot) {
      const snap = await tx.get(handDocRef(room.roomCode, p.uid));
      if (snap.exists) {
        map.set(p.uid, snap.data());
      } else {
        map.set(p.uid, {
          roomCode: room.roomCode,
          ownerId: p.uid,
          hand: [],
          drawnTileId: -1,
          canRon: false,
          ronScore: 0,
          ronDecision: 'none',
          updatedAt: Date.now(),
        });
      }
    }
  }
  return map;
}

function getPlayerHandArray(player, humanHandsMap, secret) {
  if (player.isBot) {
    return secret.botHands[player.uid] || [];
  }
  const docData = humanHandsMap.get(player.uid);
  return docData ? docData.hand || [] : [];
}

function setPlayerHandArray(player, handArr, drawnTileId, humanHandsMap, secret, now) {
  player.handCount = handArr.length;
  if (player.isBot) {
    secret.botHands[player.uid] = handArr;
  } else {
    const docData = humanHandsMap.get(player.uid);
    if (docData) {
      docData.hand = handArr;
      docData.drawnTileId = drawnTileId;
      docData.updatedAt = now;
    }
  }
}

function clearAllRonPrompts(humanHandsMap, now) {
  for (const h of humanHandsMap.values()) {
    h.canRon = false;
    h.ronScore = 0;
    h.ronDecision = 'none';
    h.updatedAt = now;
  }
}

function advanceTurnOrExhaustWall(room, secret, humanHandsMap, now) {
  clearAllRonPrompts(humanHandsMap, now);
  secret.ronCandidates = [];

  if (secret.wall.length === 0) {
    room.phase = 'round_over';
    room.ronPendingCount = 0;
    room.roundResult = {
      type: 'draw',
      winners: [],
      loserName: null,
      transfers: room.players.map((p) => ({
        name: p.name,
        delta: 0,
        newScore: p.score,
      })),
    };
    room.updatedAt = now;
    secret.updatedAt = now;
    return;
  }

  const nextTurn = (room.turnIndex + 1) % room.players.length;
  const drawn = secret.wall.pop();
  const nextPlayer = room.players[nextTurn];
  const currHand = getPlayerHandArray(nextPlayer, humanHandsMap, secret);
  const updatedHand = [...currHand, drawn];
  setPlayerHandArray(nextPlayer, updatedHand, drawn, humanHandsMap, secret, now);

  room.turnIndex = nextTurn;
  room.wallCount = secret.wall.length;
  room.phase = 'playing';
  room.ronPendingCount = 0;
  room.updatedAt = now;
  secret.updatedAt = now;
}

function resolveRonCandidatesIfComplete(room, secret, humanHandsMap, now) {
  const pending = secret.ronCandidates.filter((c) => c.decision === 'pending');
  room.ronPendingCount = pending.length;
  if (pending.length > 0) {
    room.phase = 'ron_window';
    room.updatedAt = now;
    secret.updatedAt = now;
    return;
  }

  const winners = secret.ronCandidates.filter((c) => c.decision === 'ron');
  if (winners.length === 0) {
    advanceTurnOrExhaustWall(room, secret, humanHandsMap, now);
    return;
  }

  // Official Suzume-Jong Simultaneous Ron: ALL players who declare Ron win,
  // and the discarder pays each winner's full hand score.
  const loserIdx = room.lastDiscard.playerIndex;
  const loser = room.players[loserIdx];
  const doraType = getTile(room.doraTileId).type;
  const deltas = new Array(room.players.length).fill(0);
  const winnerDetails = [];

  for (const w of winners) {
    const winnerPlayer = room.players[w.playerIndex];
    const hand5 = getPlayerHandArray(winnerPlayer, humanHandsMap, secret);
    const evalRes = evaluateHand(
      [...hand5, room.lastDiscard.tileId],
      doraType,
      w.playerIndex === room.dealerIndex,
      room.min5Required
    );
    if (!evalRes) continue;
    deltas[w.playerIndex] += evalRes.total;
    deltas[loserIdx] -= evalRes.total;
    winnerDetails.push({
      playerIndex: w.playerIndex,
      winnerName: winnerPlayer.name,
      evalRes,
    });
  }

  room.players.forEach((p, idx) => {
    p.score += deltas[idx];
  });

  clearAllRonPrompts(humanHandsMap, now);
  secret.ronCandidates = [];
  room.phase = 'round_over';
  room.ronPendingCount = 0;
  room.roundResult = {
    type: 'ron',
    winners: winnerDetails,
    loserName: loser.name,
    winningTileId: room.lastDiscard.tileId,
    transfers: room.players.map((p, idx) => ({
      name: p.name,
      delta: deltas[idx],
      newScore: p.score,
    })),
  };
  room.updatedAt = now;
  secret.updatedAt = now;
}

function applyDiscardInTx(room, secret, humanHandsMap, playerIdx, tileId, now) {
  const player = room.players[playerIdx];
  const hand = getPlayerHandArray(player, humanHandsMap, secret);
  const pos = hand.indexOf(tileId);
  if (pos === -1) {
    throw new Error('Selected tile is not in your hand.');
  }

  const nextHand = sortTileIds(hand.filter((_, i) => i !== pos));
  setPlayerHandArray(player, nextHand, -1, humanHandsMap, secret, now);
  player.discards = [...(player.discards || []), tileId];

  room.lastDiscard = {
    tileId,
    playerIndex: playerIdx,
    playerUid: player.uid,
    playerName: player.name,
  };

  const doraType = getTile(room.doraTileId).type;
  const discardType = getTile(tileId).type;
  const numPlayers = room.players.length;
  const ronCandidates = [];

  clearAllRonPrompts(humanHandsMap, now);

  for (let offset = 1; offset < numPlayers; offset++) {
    const idx = (playerIdx + offset) % numPlayers;
    const other = room.players[idx];
    const otherHand = getPlayerHandArray(other, humanHandsMap, secret);
    const isDealer = idx === room.dealerIndex;
    const evalRes = evaluateHand([...otherHand, tileId], doraType, isDealer, room.min5Required);
    if (!evalRes) continue;

    // Tile-specific Furiten check
    const isFuriten = (other.discards || []).some((dId) => getTile(dId)?.type === discardType);
    if (isFuriten) continue;

    if (other.isBot) {
      // Bots always accept a valid Ron
      ronCandidates.push({
        playerIndex: idx,
        uid: other.uid,
        isBot: true,
        score: evalRes.total,
        decision: 'ron',
      });
    } else {
      ronCandidates.push({
        playerIndex: idx,
        uid: other.uid,
        isBot: false,
        score: evalRes.total,
        decision: 'pending',
      });
      const hDoc = humanHandsMap.get(other.uid);
      if (hDoc) {
        hDoc.canRon = true;
        hDoc.ronScore = evalRes.total;
        hDoc.ronDecision = 'pending';
        hDoc.updatedAt = now;
      }
    }
  }

  secret.ronCandidates = ronCandidates;
  if (ronCandidates.length > 0) {
    resolveRonCandidatesIfComplete(room, secret, humanHandsMap, now);
  } else {
    advanceTurnOrExhaustWall(room, secret, humanHandsMap, now);
  }
}

function applyTsumoInTx(room, secret, humanHandsMap, winnerIdx, now) {
  const winner = room.players[winnerIdx];
  const hand6 = getPlayerHandArray(winner, humanHandsMap, secret);
  const doraType = getTile(room.doraTileId).type;
  const evalRes = evaluateHand(
    hand6,
    doraType,
    winnerIdx === room.dealerIndex,
    room.min5Required
  );
  if (!evalRes) {
    throw new Error('Current hand does not meet the winning requirements.');
  }

  const numOpponents = room.players.length - 1;
  const payEach = Math.ceil(evalRes.total / numOpponents);
  let totalGained = 0;

  const transfers = room.players.map((p, idx) => {
    if (idx === winnerIdx) {
      return { name: p.name, delta: 0, newScore: p.score };
    }
    p.score -= payEach;
    totalGained += payEach;
    return { name: p.name, delta: -payEach, newScore: p.score };
  });

  winner.score += totalGained;
  transfers[winnerIdx] = {
    name: winner.name,
    delta: totalGained,
    newScore: winner.score,
  };

  clearAllRonPrompts(humanHandsMap, now);
  secret.ronCandidates = [];
  room.phase = 'round_over';
  room.ronPendingCount = 0;
  room.roundResult = {
    type: 'tsumo',
    winners: [
      {
        playerIndex: winnerIdx,
        winnerName: winner.name,
        evalRes,
      },
    ],
    loserName: null,
    transfers,
  };
  room.updatedAt = now;
  secret.updatedAt = now;
}

const activeBotTimers = new Map();

function scheduleBotStepIfNeeded(roomCode, roomSnapshot) {
  if (!roomSnapshot || roomSnapshot.phase !== 'playing') return;
  const activePlayer = roomSnapshot.players[roomSnapshot.turnIndex];
  if (!activePlayer || !activePlayer.isBot) return;

  if (activeBotTimers.has(roomCode)) {
    clearTimeout(activeBotTimers.get(roomCode));
  }

  const timer = setTimeout(async () => {
    activeBotTimers.delete(roomCode);
    try {
      await executeSingleBotTurn(roomCode);
    } catch (err) {
      console.error(`Bot turn error in room ${roomCode}:`, err.message);
    }
  }, 620);

  activeBotTimers.set(roomCode, timer);
}

async function executeSingleBotTurn(roomCode) {
  let nextRoomSnapshot = null;

  await db.runTransaction(async (tx) => {
    const roomRef = db.collection('rooms').doc(roomCode);
    const secretRef = db.collection('roomSecrets').doc(roomCode);
    const [roomSnap, secretSnap] = await Promise.all([tx.get(roomRef), tx.get(secretRef)]);
    if (!roomSnap.exists || !secretSnap.exists) return;

    const room = roomSnap.data();
    const secret = secretSnap.data();
    if (room.phase !== 'playing') return;

    const botIdx = room.turnIndex;
    const bot = room.players[botIdx];
    if (!bot || !bot.isBot) return;

    const humanHandsMap = await loadHumanHandsInTx(tx, room);
    const now = Date.now();
    const botHand = getPlayerHandArray(bot, humanHandsMap, secret);
    const doraType = getTile(room.doraTileId).type;
    const isDealer = botIdx === room.dealerIndex;

    if (evaluateHand(botHand, doraType, isDealer, room.min5Required)) {
      applyTsumoInTx(room, secret, humanHandsMap, botIdx, now);
    } else {
      const oppDiscards = room.players
        .filter((_, idx) => idx !== botIdx)
        .map((p) => p.discards || []);
      const discardId = chooseBotDiscard(
        botHand,
        bot.discards || [],
        oppDiscards,
        doraType,
        isDealer,
        room.min5Required
      );
      applyDiscardInTx(room, secret, humanHandsMap, botIdx, discardId, now);
    }

    tx.set(roomRef, room);
    tx.set(secretRef, secret);
    for (const [uid, hDoc] of humanHandsMap.entries()) {
      tx.set(handDocRef(roomCode, uid), hDoc);
    }
    nextRoomSnapshot = room;
  });

  if (nextRoomSnapshot) {
    scheduleBotStepIfNeeded(roomCode, nextRoomSnapshot);
  }
}

// ============================================================================
// REST API ROUTES
// ============================================================================

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/rooms/create', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const displayName = sanitizeDisplayName(
      req.body?.displayName || req.user.name,
      'Player 1'
    );
    const soloBots = Math.max(0, Math.min(4, Number(req.body?.soloBots) || 0));
    const maxRotations = [1, 2, 4].includes(Number(req.body?.maxRotations))
      ? Number(req.body.maxRotations)
      : 2;
    const min5Required = req.body?.min5Required !== false;
    const autoStart = Boolean(req.body?.autoStart) && soloBots >= 1;

    let roomCode = '';
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateRoomCode();
      const existing = await db.collection('rooms').doc(candidate).get();
      if (!existing.exists) {
        roomCode = candidate;
        break;
      }
    }
    if (!roomCode) {
      return res.status(503).json({ error: 'Unable to allocate room code. Try again.' });
    }

    const now = Date.now();
    const players = [
      {
        uid,
        name: displayName,
        isBot: false,
        score: 40,
        handCount: 0,
        discards: [],
      },
    ];

    for (let i = 0; i < soloBots; i++) {
      players.push({
        uid: `bot_${i + 1}_${Math.random().toString(36).slice(2, 6)}`,
        name: BOT_NAMES[i % BOT_NAMES.length],
        isBot: true,
        score: 40,
        handCount: 0,
        discards: [],
      });
    }

    const room = {
      roomCode,
      hostUid: uid,
      phase: 'lobby',
      maxRotations,
      min5Required,
      roundNumber: 0,
      dealerIndex: 0,
      turnIndex: 0,
      wallCount: 44,
      doraTileId: -1,
      lastDiscard: null,
      ronPendingCount: 0,
      roundResult: null,
      participantUids: [uid],
      players,
      recentMessages: [],
      createdAt: now,
      updatedAt: now,
    };

    const secret = {
      roomCode,
      hostUid: uid,
      wall: [],
      botHands: {},
      ronCandidates: [],
      updatedAt: now,
    };

    let handDocs = [
      {
        uid,
        data: {
          roomCode,
          ownerId: uid,
          hand: [],
          drawnTileId: -1,
          canRon: false,
          ronScore: 0,
          ronDecision: 'none',
          updatedAt: now,
        },
      },
    ];

    if (autoStart) {
      handDocs = setupRoundState(room, secret, true);
    }

    const batch = db.batch();
    batch.set(db.collection('rooms').doc(roomCode), room);
    batch.set(db.collection('roomSecrets').doc(roomCode), secret);
    for (const h of handDocs) {
      batch.set(handDocRef(roomCode, h.uid), h.data);
    }
    await batch.commit();

    scheduleBotStepIfNeeded(roomCode, room);
    res.json({ ok: true, roomCode });
  } catch (err) {
    console.error('Create room error:', err);
    res.status(500).json({ error: err.message || 'Failed to create room.' });
  }
});

app.post('/api/rooms/join', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    if (!/^[A-Z2-9]{4}$/.test(roomCode)) {
      return res.status(400).json({ error: 'Enter a valid 4-character room code.' });
    }
    const displayName = sanitizeDisplayName(
      req.body?.displayName || req.user.name,
      'Friend'
    );

    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const roomSnap = await tx.get(roomRef);
      if (!roomSnap.exists) {
        throw new Error(`Room ${roomCode} was not found. Double-check the 4-letter code.`);
      }
      const room = roomSnap.data();
      const now = Date.now();

      const existingPlayer = room.players.find((p) => p.uid === uid);
      if (existingPlayer) {
        existingPlayer.name = displayName;
        room.updatedAt = now;
        tx.set(roomRef, room);
        return;
      }

      if (room.phase !== 'lobby') {
        throw new Error('This match is already in progress.');
      }
      if (room.players.length >= 5) {
        throw new Error('This room already has the maximum 5 players.');
      }

      room.players.push({
        uid,
        name: displayName,
        isBot: false,
        score: 40,
        handCount: 0,
        discards: [],
      });
      if (!room.participantUids.includes(uid)) {
        room.participantUids.push(uid);
      }
      room.updatedAt = now;

      tx.set(roomRef, room);
      tx.set(handDocRef(roomCode, uid), {
        roomCode,
        ownerId: uid,
        hand: [],
        drawnTileId: -1,
        canRon: false,
        ronScore: 0,
        ronDecision: 'none',
        updatedAt: now,
      });
    });

    res.json({ ok: true, roomCode });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not join room.' });
  }
});

app.post('/api/rooms/settings', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const snap = await tx.get(roomRef);
      if (!snap.exists) throw new Error('Room not found.');
      const room = snap.data();
      if (room.hostUid !== uid) throw new Error('Only the host can change table rules.');
      if (room.phase !== 'lobby') throw new Error('Cannot change rules after match starts.');

      if ([1, 2, 4].includes(Number(req.body?.maxRotations))) {
        room.maxRotations = Number(req.body.maxRotations);
      }
      if (typeof req.body?.min5Required === 'boolean') {
        room.min5Required = req.body.min5Required;
      }
      room.updatedAt = Date.now();
      tx.set(roomRef, room);
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/rooms/bot', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    const action = req.body?.action;

    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const snap = await tx.get(roomRef);
      if (!snap.exists) throw new Error('Room not found.');
      const room = snap.data();
      if (room.hostUid !== uid) throw new Error('Only the host can manage AI bots.');
      if (room.phase !== 'lobby') throw new Error('Bots can only be changed in the lobby.');

      if (action === 'add') {
        if (room.players.length >= 5) throw new Error('Table is full (5 players max).');
        const botCount = room.players.filter((p) => p.isBot).length;
        room.players.push({
          uid: `bot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          name: BOT_NAMES[botCount % BOT_NAMES.length],
          isBot: true,
          score: 40,
          handCount: 0,
          discards: [],
        });
      } else if (action === 'remove') {
        const botId = String(req.body?.botUid || '');
        room.players = room.players.filter((p) => !(p.isBot && p.uid === botId));
      }
      room.updatedAt = Date.now();
      tx.set(roomRef, room);
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/rooms/start', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    let updatedRoom = null;

    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const secretRef = db.collection('roomSecrets').doc(roomCode);
      const [roomSnap, secretSnap] = await Promise.all([tx.get(roomRef), tx.get(secretRef)]);
      if (!roomSnap.exists || !secretSnap.exists) throw new Error('Room not found.');

      const room = roomSnap.data();
      const secret = secretSnap.data();
      if (room.hostUid !== uid) throw new Error('Only the host can start the match.');
      if (room.players.length < 2) throw new Error('Need at least 2 players (or add an AI Bot).');

      const handDocs = setupRoundState(room, secret, true);
      tx.set(roomRef, room);
      tx.set(secretRef, secret);
      for (const h of handDocs) {
        tx.set(handDocRef(roomCode, h.uid), h.data);
      }
      updatedRoom = room;
    });

    scheduleBotStepIfNeeded(roomCode, updatedRoom);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/rooms/action', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    const actionType = String(req.body?.type || '');
    let updatedRoom = null;

    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const secretRef = db.collection('roomSecrets').doc(roomCode);
      const [roomSnap, secretSnap] = await Promise.all([tx.get(roomRef), tx.get(secretRef)]);
      if (!roomSnap.exists || !secretSnap.exists) throw new Error('Room not found.');

      const room = roomSnap.data();
      const secret = secretSnap.data();
      const playerIdx = room.players.findIndex((p) => p.uid === uid);
      if (playerIdx === -1) throw new Error('You are not seated at this table.');

      const humanHandsMap = await loadHumanHandsInTx(tx, room);
      const now = Date.now();

      if (actionType === 'discard') {
        if (room.phase !== 'playing' || room.turnIndex !== playerIdx) {
          throw new Error('It is not currently your turn to discard.');
        }
        const tileId = Number(req.body?.tileId);
        applyDiscardInTx(room, secret, humanHandsMap, playerIdx, tileId, now);
      } else if (actionType === 'tsumo') {
        if (room.phase !== 'playing' || room.turnIndex !== playerIdx) {
          throw new Error('It is not currently your turn.');
        }
        applyTsumoInTx(room, secret, humanHandsMap, playerIdx, now);
      } else if (actionType === 'ron' || actionType === 'pass') {
        if (room.phase !== 'ron_window') {
          throw new Error('Ron window is no longer active.');
        }
        const cand = secret.ronCandidates.find((c) => c.playerIndex === playerIdx);
        if (!cand || cand.decision !== 'pending') {
          throw new Error('No pending Ron call for your seat.');
        }
        cand.decision = actionType;
        const hDoc = humanHandsMap.get(uid);
        if (hDoc) {
          hDoc.canRon = false;
          hDoc.ronDecision = actionType;
          hDoc.updatedAt = now;
        }
        resolveRonCandidatesIfComplete(room, secret, humanHandsMap, now);
      } else {
        throw new Error('Unknown game action.');
      }

      tx.set(roomRef, room);
      tx.set(secretRef, secret);
      for (const [hUid, hDoc] of humanHandsMap.entries()) {
        tx.set(handDocRef(roomCode, hUid), hDoc);
      }
      updatedRoom = room;
    });

    scheduleBotStepIfNeeded(roomCode, updatedRoom);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/rooms/next', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    let updatedRoom = null;

    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const secretRef = db.collection('roomSecrets').doc(roomCode);
      const [roomSnap, secretSnap] = await Promise.all([tx.get(roomRef), tx.get(secretRef)]);
      if (!roomSnap.exists || !secretSnap.exists) throw new Error('Room not found.');

      const room = roomSnap.data();
      const secret = secretSnap.data();
      if (room.hostUid !== uid) throw new Error('Waiting for the Host to advance.');

      if (room.phase === 'match_over') {
        const handDocs = setupRoundState(room, secret, true);
        tx.set(roomRef, room);
        tx.set(secretRef, secret);
        for (const h of handDocs) {
          tx.set(handDocRef(roomCode, h.uid), h.data);
        }
        updatedRoom = room;
        return;
      }

      if (room.phase !== 'round_over') {
        throw new Error('Round is still active.');
      }

      const totalRounds = room.players.length * room.maxRotations;
      if (room.roundNumber >= totalRounds) {
        room.phase = 'match_over';
        room.updatedAt = Date.now();
        tx.set(roomRef, room);
        updatedRoom = room;
      } else {
        const handDocs = setupRoundState(room, secret, false);
        tx.set(roomRef, room);
        tx.set(secretRef, secret);
        for (const h of handDocs) {
          tx.set(handDocRef(roomCode, h.uid), h.data);
        }
        updatedRoom = room;
      }
    });

    scheduleBotStepIfNeeded(roomCode, updatedRoom);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/rooms/emote', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    const text = String(req.body?.text || '')
      .replace(/[\r\n\t<>]/g, '')
      .trim()
      .slice(0, 48);
    if (!text) return res.status(400).json({ error: 'Empty message.' });

    await db.runTransaction(async (tx) => {
      const roomRef = db.collection('rooms').doc(roomCode);
      const snap = await tx.get(roomRef);
      if (!snap.exists) throw new Error('Room not found.');
      const room = snap.data();
      const player = room.players.find((p) => p.uid === uid);
      if (!player) throw new Error('Not seated in this room.');

      const now = Date.now();
      const msgs = Array.isArray(room.recentMessages) ? room.recentMessages : [];
      msgs.push({
        id: `${now}_${Math.random().toString(36).slice(2, 6)}`,
        senderUid: uid,
        senderName: player.name,
        text,
        createdAt: now,
      });
      room.recentMessages = msgs.slice(-12);
      room.updatedAt = now;
      tx.set(roomRef, room);
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/rooms/tick', requireAuth, async (req, res) => {
  try {
    const roomCode = String(req.body?.roomCode || '').trim().toUpperCase();
    if (/^[A-Z2-9]{4}$/.test(roomCode)) {
      await executeSingleBotTurn(roomCode);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Static assets
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/styles.css', (_req, res) => {
  res.sendFile(path.join(__dirname, 'styles.css'));
});
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(PORT, host, () => {
  console.log(`Suzume-Jong server listening at http://localhost:${PORT}`);
});
