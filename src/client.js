import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  collection,
  query,
  where,
  onSnapshot,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  ALL_TILES,
  WIND_LABELS,
  getTile,
  getTileShortLabel,
  sortTileIds,
  evaluateHand,
  analyzeTenpai,
  renderTileSVG,
} from './gameEngine.js';

// ============================================================================
// 1. 127.0.0.1 -> localhost GUARD & EMBEDDED PREVIEW DETECTION
// ============================================================================
const standaloneUrl = new URL(window.location.href);
if (standaloneUrl.hostname === '127.0.0.1') {
  standaloneUrl.hostname = 'localhost';
  window.location.replace(standaloneUrl.toString());
}

const isEmbeddedFrame = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

// When hosted on GitHub Pages (williamwwlww.github.io), point API requests at Cloud Run
const CLOUD_RUN_BACKEND_ORIGIN = 'https://suzume-jong-188702333981.asia-southeast1.run.app';
function getApiBase() {
  if (
    window.location.hostname.endsWith('github.io') &&
    CLOUD_RUN_BACKEND_ORIGIN.startsWith('https://')
  ) {
    return CLOUD_RUN_BACKEND_ORIGIN;
  }
  return '';
}

// ============================================================================
// 2. FIREBASE SDK INITIALIZATION & STRUCTURED ERROR HANDLING
// ============================================================================
const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
};

export function handleFirestoreError(error, operationType, path) {
  const u = auth.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid ?? null,
      email: u?.email ?? null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId ?? null,
      providerInfo:
        u?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  showErrorAlert(errInfo.error);
  throw new Error(JSON.stringify(errInfo));
}

// ============================================================================
// 3. SYNTHESIZED TILE AUDIO (WEB AUDIO API)
// ============================================================================
let audioCtx = null;
let soundEnabled = true;

function getAudio() {
  if (!soundEnabled) return null;
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playSfx(kind) {
  const ctx = getAudio();
  if (!ctx) return;
  const now = ctx.currentTime;
  if (kind === 'clack') {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(940, now);
    osc.frequency.exponentialRampToValueAtTime(230, now + 0.048);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.052);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.055);
  } else if (kind === 'draw') {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(510, now);
    osc.frequency.exponentialRampToValueAtTime(770, now + 0.06);
    gain.gain.setValueAtTime(0.12, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.068);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.07);
  } else if (kind === 'win') {
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + idx * 0.075);
      gain.gain.setValueAtTime(0.16, now + idx * 0.075);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.075 + 0.32);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.075);
      osc.stop(now + idx * 0.075 + 0.34);
    });
  }
}

// ============================================================================
// 4. CLIENT APPLICATION STATE & SCOPED LISTENERS
// ============================================================================
let currentUser = null;
let playerPrefDoc = null;
let helperEnabled = true;

let activeRoomCode = null;
let roomState = null;
let myHandState = null;
let myActiveRooms = [];
let selectedTileId = null;
let lastSeenMessageId = null;
let actionBusy = false;

let unsubMyRooms = null;
let unsubAllMyHands = null;
let unsubActiveRoom = null;
let botWatchdogTimer = null;
const myHandsByRoom = new Map();

function cleanupAuthListeners() {
  if (unsubMyRooms) { unsubMyRooms(); unsubMyRooms = null; }
  if (unsubAllMyHands) { unsubAllMyHands(); unsubAllMyHands = null; }
  if (unsubActiveRoom) { unsubActiveRoom(); unsubActiveRoom = null; }
  if (botWatchdogTimer) { clearTimeout(botWatchdogTimer); botWatchdogTimer = null; }
  myHandsByRoom.clear();
  myActiveRooms = [];
  myHandState = null;
  roomState = null;
  playerPrefDoc = null;
}

// ============================================================================
// 5. UI HELPERS & TILE HTML BUILDER
// ============================================================================
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function showToast(msg) {
  const el = document.getElementById('toast-banner');
  el.textContent = msg;
  el.classList.add('visible');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('visible'), 2300);
}

function showErrorAlert(msg) {
  const banner = document.getElementById('error-alert-banner');
  const textEl = document.getElementById('error-alert-text');
  if (!msg) {
    banner.classList.add('hidden');
    return;
  }
  textEl.textContent = msg;
  banner.classList.remove('hidden');
}

function revealExternalSignInLink(show) {
  const link = document.getElementById('link-open-external-signin');
  link.href = standaloneUrl.toString();
  link.classList.toggle('hidden', !show);
}

function buildTileHTML(tileId, size = 'lg', opts = {}) {
  const tile = getTile(tileId);
  if (!tile) return '';
  const isDora = opts.doraType !== undefined && opts.doraType !== null && tile.type === opts.doraType;
  const classes = [
    'mj-tile',
    `mj-tile-${size}`,
    tile.isRed ? 'mj-tile-red' : '',
    isDora ? 'mj-tile-dora' : '',
    opts.selected ? 'mj-tile-selected' : '',
    opts.drawn ? 'mj-tile-drawn' : '',
    opts.latest ? 'mj-tile-latest' : '',
    opts.clickable ? 'mj-tile-clickable' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const doraBadge = isDora ? '<span class="tile-dora-mark">★</span>' : '';
  const redBadge = tile.isRed ? '<span class="tile-red-mark">赤</span>' : '';
  const tenpaiPip = opts.tenpaiHint ? '<span class="tile-tenpai-pip" title="Discard for Tenpai"></span>' : '';
  const dataAttr = opts.dataAttr || '';

  return `<div class="${classes}" ${dataAttr}>${tenpaiPip}${renderTileSVG(tile)}${doraBadge}${redBadge}</div>`;
}

// ============================================================================
// 6. GOOGLE SIGN-IN & PLAYER PREFERENCES (FIRESTORE)
// ============================================================================
async function ensureSignedIn() {
  if (auth.currentUser) return auth.currentUser;
  try {
    showErrorAlert('');
    const cred = await signInWithPopup(auth, new GoogleAuthProvider());
    revealExternalSignInLink(isEmbeddedFrame);
    return cred.user;
  } catch (err) {
    const code = err?.code || '';
    if (
      isEmbeddedFrame ||
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      revealExternalSignInLink(true);
    }
    if (code === 'auth/unauthorized-domain') {
      showErrorAlert('Sign-in domain is still propagating (takes up to 60s). Reload or tap Open in Browser.');
    } else if (code !== 'auth/popup-closed-by-user') {
      showErrorAlert(err?.message || 'Google Sign-In could not complete.');
    }
    return null;
  }
}

function getEffectiveDisplayName() {
  const inputVal = document.getElementById('input-display-name').value.trim().slice(0, 20);
  if (inputVal) return inputVal;
  if (playerPrefDoc?.displayName) return playerPrefDoc.displayName;
  if (auth.currentUser?.displayName) return auth.currentUser.displayName.slice(0, 20);
  return 'Player';
}

async function loadPlayerPrefs(user) {
  const path = `playerPrefs/${user.uid}`;
  try {
    const snap = await getDoc(doc(db, 'playerPrefs', user.uid));
    if (snap.exists()) {
      playerPrefDoc = snap.data();
      if (playerPrefDoc.displayName) {
        document.getElementById('input-display-name').value = playerPrefDoc.displayName;
      }
      if (typeof playerPrefDoc.helperEnabled === 'boolean') {
        helperEnabled = playerPrefDoc.helperEnabled;
      }
      if (typeof playerPrefDoc.soundEnabled === 'boolean') {
        soundEnabled = playerPrefDoc.soundEnabled;
      }
      syncToggleButtonsUI();
    } else {
      playerPrefDoc = null;
      const fallbackName = (user.displayName || 'Player').slice(0, 20);
      if (!document.getElementById('input-display-name').value.trim()) {
        document.getElementById('input-display-name').value = fallbackName;
      }
    }
  } catch (err) {
    if (String(err?.message || '').includes('Missing or insufficient permissions')) {
      handleFirestoreError(err, OperationType.GET, path);
    }
  }
}

async function savePlayerPrefsToFirestore(silent = false) {
  const user = await ensureSignedIn();
  if (!user) return;

  if (!playerPrefDoc || playerPrefDoc.ownerId !== user.uid) {
    await loadPlayerPrefs(user);
  }

  const displayName = getEffectiveDisplayName();
  const now = Math.max(Date.now(), (playerPrefDoc?.updatedAt || 0) + 1);
  const createdAt = playerPrefDoc?.createdAt || now;
  const payload = {
    ownerId: user.uid,
    displayName,
    helperEnabled: Boolean(helperEnabled),
    soundEnabled: Boolean(soundEnabled),
    createdAt,
    updatedAt: now,
  };

  const path = `playerPrefs/${user.uid}`;
  try {
    await setDoc(doc(db, 'playerPrefs', user.uid), payload);
    playerPrefDoc = payload;
    if (!silent) showToast('Saved table profile!');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// ============================================================================
// 7. BACKEND API CALLER & REAL-TIME FIRESTORE SUBSCRIPTIONS
// ============================================================================
async function callRoomApi(endpoint, bodyObj) {
  const user = await ensureSignedIn();
  if (!user) return null;
  const idToken = await user.getIdToken();
  const resp = await fetch(`${getApiBase()}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(bodyObj),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `Request failed (${resp.status})`);
  }
  return data;
}

function subscribeToRoom(roomCode) {
  if (unsubActiveRoom) {
    unsubActiveRoom();
    unsubActiveRoom = null;
  }
  activeRoomCode = roomCode;
  selectedTileId = null;
  myHandState = myHandsByRoom.get(roomCode) || null;

  if (!auth.currentUser || !roomCode) {
    renderViews();
    return;
  }

  unsubActiveRoom = onSnapshot(
    doc(db, 'rooms', roomCode),
    (snap) => {
      if (!snap.exists()) {
        showToast('Room closed.');
        leaveTableToHome();
        return;
      }
      const incoming = snap.data();
      const prevPhase = roomState?.phase;
      const prevTurn = roomState?.turnIndex;
      roomState = incoming;

      // Toast incoming quick table emote/chat
      const msgs = incoming.recentMessages || [];
      if (msgs.length > 0) {
        const latest = msgs[msgs.length - 1];
        if (lastSeenMessageId && lastSeenMessageId !== latest.id) {
          playSfx('draw');
        }
        lastSeenMessageId = latest.id;
      }

      if (incoming.phase === 'round_over' && prevPhase && prevPhase !== 'round_over') {
        playSfx('win');
      } else if (incoming.phase === 'playing' && prevTurn !== undefined && incoming.turnIndex !== prevTurn) {
        playSfx('draw');
      }

      armBotWatchdogIfNeeded();
      renderViews();
    },
    (err) => handleFirestoreError(err, OperationType.GET, `rooms/${roomCode}`)
  );
}

function armBotWatchdogIfNeeded() {
  if (botWatchdogTimer) {
    clearTimeout(botWatchdogTimer);
    botWatchdogTimer = null;
  }
  if (!roomState || roomState.phase !== 'playing' || !activeRoomCode) return;
  const activeSeat = roomState.players?.[roomState.turnIndex];
  if (!activeSeat || !activeSeat.isBot) return;

  botWatchdogTimer = setTimeout(() => {
    if (roomState?.phase === 'playing' && roomState.players?.[roomState.turnIndex]?.isBot) {
      callRoomApi('/api/rooms/tick', { roomCode: activeRoomCode }).catch(() => {});
    }
  }, 2800);
}

onAuthStateChanged(auth, async (user) => {
  cleanupAuthListeners();
  currentUser = user;
  updateAccountHeaderUI();
  revealExternalSignInLink(isEmbeddedFrame && !user);

  if (!user) {
    activeRoomCode = null;
    renderViews();
    return;
  }

  await loadPlayerPrefs(user);

  // Scoped listener 1: All private hands owned by this user
  const handsQ = query(collection(db, 'roomHands'), where('ownerId', '==', user.uid));
  unsubAllMyHands = onSnapshot(
    handsQ,
    (snap) => {
      snap.docs.forEach((d) => {
        const data = d.data();
        myHandsByRoom.set(data.roomCode, data);
      });
      if (activeRoomCode && myHandsByRoom.has(activeRoomCode)) {
        myHandState = myHandsByRoom.get(activeRoomCode);
        renderViews();
      }
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'roomHands')
  );

  // Scoped listener 2: Active rooms where this user is a seated participant
  const roomsQ = query(collection(db, 'rooms'), where('participantUids', 'array-contains', user.uid));
  unsubMyRooms = onSnapshot(
    roomsQ,
    (snap) => {
      myActiveRooms = snap.docs
        .map((d) => d.data())
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, 4);
      renderActiveRoomsList();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'rooms')
  );

  if (activeRoomCode) {
    subscribeToRoom(activeRoomCode);
  }
});

// ============================================================================
// 8. ROOM & GAMEPLAY USER ACTIONS
// ============================================================================
async function handleCreateFriendRoom() {
  if (actionBusy) return;
  actionBusy = true;
  showErrorAlert('');
  try {
    const user = await ensureSignedIn();
    if (!user) return;
    await savePlayerPrefsToFirestore(true);
    const res = await callRoomApi('/api/rooms/create', {
      displayName: getEffectiveDisplayName(),
      soloBots: 0,
      maxRotations: 2,
      min5Required: true,
      autoStart: false,
    });
    if (res?.roomCode) {
      updateUrlRoomParam(res.roomCode);
      subscribeToRoom(res.roomCode);
      showToast(`Room ${res.roomCode} ready!`);
    }
  } catch (err) {
    showErrorAlert(err.message);
  } finally {
    actionBusy = false;
  }
}

async function handleJoinFriendRoom(explicitCode = null) {
  if (actionBusy) return;
  const code = (explicitCode || document.getElementById('input-room-code').value)
    .trim()
    .toUpperCase();
  if (!/^[A-Z2-9]{4}$/.test(code)) {
    showErrorAlert('Please enter a valid 4-character Room Code.');
    return;
  }

  actionBusy = true;
  showErrorAlert('');
  try {
    const user = await ensureSignedIn();
    if (!user) return;
    await savePlayerPrefsToFirestore(true);
    const res = await callRoomApi('/api/rooms/join', {
      roomCode: code,
      displayName: getEffectiveDisplayName(),
    });
    if (res?.roomCode) {
      updateUrlRoomParam(res.roomCode);
      subscribeToRoom(res.roomCode);
      showToast(`Joined table ${res.roomCode}!`);
    }
  } catch (err) {
    showErrorAlert(err.message);
  } finally {
    actionBusy = false;
  }
}

async function handleStartSoloTable() {
  if (actionBusy) return;
  actionBusy = true;
  showErrorAlert('');
  try {
    const user = await ensureSignedIn();
    if (!user) return;
    await savePlayerPrefsToFirestore(true);
    const soloBots = Number(document.getElementById('select-solo-bots').value) || 3;
    const maxRotations = Number(document.getElementById('select-solo-rotations').value) || 2;
    const res = await callRoomApi('/api/rooms/create', {
      displayName: getEffectiveDisplayName(),
      soloBots,
      maxRotations,
      min5Required: true,
      autoStart: true,
    });
    if (res?.roomCode) {
      subscribeToRoom(res.roomCode);
    }
  } catch (err) {
    showErrorAlert(err.message);
  } finally {
    actionBusy = false;
  }
}

function leaveTableToHome() {
  if (unsubActiveRoom) {
    unsubActiveRoom();
    unsubActiveRoom = null;
  }
  activeRoomCode = null;
  roomState = null;
  myHandState = null;
  selectedTileId = null;
  updateUrlRoomParam(null);
  document.getElementById('modal-round-result').classList.add('hidden');
  renderViews();
}

function updateUrlRoomParam(code) {
  const url = new URL(window.location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
}

function getShareableInviteUrl() {
  const url = new URL(window.location.origin + window.location.pathname);
  if (activeRoomCode) url.searchParams.set('room', activeRoomCode);
  return url.toString();
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(label);
  }
}

// ============================================================================
// 9. VIEW RENDERING (HOME, LOBBY, PORTRAIT GAME TABLE, MODALS)
// ============================================================================
function updateAccountHeaderUI() {
  const label = document.getElementById('account-status-label');
  const btn = document.getElementById('btn-auth-toggle');
  if (currentUser) {
    const who = currentUser.displayName || currentUser.email || 'Player';
    label.innerHTML = `Signed in as <strong>${escapeHtml(who)}</strong>`;
    btn.textContent = 'Sign Out';
  } else {
    label.textContent = 'Ready to play · Sign in when joining a table';
    btn.textContent = 'Sign in with Google';
  }
}

function syncToggleButtonsUI() {
  const sIcon = soundEnabled ? '🔊' : '🔇';
  document.getElementById('icon-sound-home').textContent = sIcon;
  document.getElementById('btn-table-sound').textContent = sIcon;
  document.getElementById('btn-table-helper').classList.toggle('off', !helperEnabled);
}

function renderActiveRoomsList() {
  const box = document.getElementById('active-rooms-section');
  const list = document.getElementById('active-rooms-list');
  const resumable = myActiveRooms.filter((r) => r.phase !== 'match_over');
  if (!currentUser || resumable.length === 0) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  list.innerHTML = resumable
    .map((r) => {
      const names = (r.players || []).map((p) => escapeHtml(p.name)).join(', ');
      const status = r.phase === 'lobby' ? 'Lobby' : `Round ${r.roundNumber}`;
      return `<div class="active-room-item" data-rejoin="${escapeHtml(r.roomCode)}">
        <div style="min-width:0;">
          <div style="font-size:0.78rem; font-weight:800; color:var(--brass-bright); letter-spacing:0.08em;">
            Room ${escapeHtml(r.roomCode)} · <span style="color:var(--ink-light); letter-spacing:0;">${status}</span>
          </div>
          <div style="font-size:0.68rem; color:var(--ink-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
            ${names}
          </div>
        </div>
        <span class="btn-jade" style="padding:5px 10px; font-size:0.72rem;">Rejoin</span>
      </div>`;
    })
    .join('');

  list.querySelectorAll('[data-rejoin]').forEach((el) => {
    el.addEventListener('click', () => {
      const code = el.getAttribute('data-rejoin');
      updateUrlRoomParam(code);
      subscribeToRoom(code);
    });
  });
}

function renderViews() {
  const vHome = document.getElementById('view-home');
  const vLobby = document.getElementById('view-lobby');
  const vTable = document.getElementById('view-table');

  if (!activeRoomCode || !roomState) {
    vHome.classList.remove('hidden');
    vLobby.classList.add('hidden');
    vTable.classList.add('hidden');
    document.getElementById('modal-round-result').classList.add('hidden');
    return;
  }

  if (roomState.phase === 'lobby') {
    vHome.classList.add('hidden');
    vLobby.classList.remove('hidden');
    vTable.classList.add('hidden');
    document.getElementById('modal-round-result').classList.add('hidden');
    renderLobbyView();
    return;
  }

  vHome.classList.add('hidden');
  vLobby.classList.add('hidden');
  vTable.classList.remove('hidden');
  renderTableView();
}

function renderLobbyView() {
  const isHost = currentUser && roomState.hostUid === currentUser.uid;
  document.getElementById('lobby-room-code').textContent = roomState.roomCode;
  document.getElementById('lobby-seat-count').textContent = String(roomState.players.length);
  document.getElementById('lobby-rules-summary').textContent =
    `${roomState.maxRotations} Rotations · ${roomState.min5Required ? '5-Pt Min' : 'No Min'}`;

  document.getElementById('select-lobby-rotations').value = String(roomState.maxRotations || 2);
  document.getElementById('btn-lobby-min5').textContent =
    `5-Pt Min: ${roomState.min5Required ? 'ON' : 'OFF'}`;

  const seatsEl = document.getElementById('lobby-seats-list');
  seatsEl.innerHTML = roomState.players
    .map((p, i) => {
      let rightBadge = '<span style="font-size:0.7rem; color:#6ee7b7; font-weight:700;">Ready</span>';
      if (p.uid === roomState.hostUid) {
        rightBadge = '<span class="oya-tag">HOST</span>';
      } else if (p.isBot && isHost) {
        rightBadge = `<button type="button" class="btn-danger" style="padding:3px 8px; font-size:0.68rem;" data-remove-bot="${escapeHtml(p.uid)}">Remove</button>`;
      } else if (p.isBot) {
        rightBadge = '<span style="font-size:0.7rem; color:var(--ink-muted); font-weight:700;">AI Bot</span>';
      }
      return `<div class="seat-item">
        <div style="display:flex; align-items:center; gap:9px;">
          <span class="seat-badge">${i + 1}</span>
          <span style="font-size:0.86rem; font-weight:700;">${escapeHtml(p.name)}</span>
        </div>
        ${rightBadge}
      </div>`;
    })
    .join('');

  seatsEl.querySelectorAll('[data-remove-bot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      callRoomApi('/api/rooms/bot', {
        roomCode: roomState.roomCode,
        action: 'remove',
        botUid: btn.getAttribute('data-remove-bot'),
      }).catch((e) => showErrorAlert(e.message));
    });
  });

  document.getElementById('lobby-host-box').classList.toggle('hidden', !isHost);
  document.getElementById('lobby-guest-notice').classList.toggle('hidden', isHost);
  document.getElementById('btn-lobby-add-bot').disabled = roomState.players.length >= 5;
  document.getElementById('btn-lobby-start').disabled = roomState.players.length < 2;
}

function renderTableView() {
  const myIdx = roomState.players.findIndex((p) => p.uid === currentUser?.uid);
  if (myIdx === -1) return;
  const me = roomState.players[myIdx];
  const numPlayers = roomState.players.length;
  const doraTile = getTile(roomState.doraTileId);
  const doraType = doraTile ? doraTile.type : null;

  // Top Bar
  document.getElementById('btn-table-room-code').textContent = roomState.roomCode;
  const windObj = WIND_LABELS[Math.floor((roomState.roundNumber - 1) / numPlayers) % 4];
  const subHand = ((roomState.roundNumber - 1) % numPlayers) + 1;
  document.getElementById('table-round-wind').textContent = `${windObj.jp} ${subHand} · ${windObj.en}`;
  document.getElementById('table-wall-count').textContent = String(roomState.wallCount);
  document.getElementById('table-dora-tile').innerHTML =
    doraTile ? buildTileHTML(roomState.doraTileId, 'xs') : '';

  // Opponents Grid
  const oppGrid = document.getElementById('table-opponents-grid');
  oppGrid.className = `opponents-grid ${numPlayers - 1 === 1 ? 'cols-1' : 'cols-2'}`;
  let oppHtml = '';
  for (let offset = 1; offset < numPlayers; offset++) {
    const idx = (myIdx + offset) % numPlayers;
    const p = roomState.players[idx];
    const isTurn = roomState.phase === 'playing' && roomState.turnIndex === idx;
    const isOya = idx === roomState.dealerIndex;
    const isLatestDiscarder = roomState.lastDiscard && roomState.lastDiscard.playerIndex === idx;
    const discardsHtml = (p.discards || [])
      .map((dId, dIdx) =>
        buildTileHTML(dId, 'xs', {
          doraType,
          latest: isLatestDiscarder && dIdx === p.discards.length - 1,
        })
      )
      .join('');

    oppHtml += `<div class="opp-card ${isTurn ? 'active-turn' : ''}">
      <div class="opp-header">
        <div style="display:flex; align-items:center; gap:4px; min-width:0;">
          ${isOya ? '<span class="oya-tag">親</span>' : ''}
          <span class="opp-name">${escapeHtml(p.name)}</span>
        </div>
        <span class="opp-score tabular">${p.score} pts</span>
      </div>
      <div class="opp-discards">
        ${discardsHtml || '<span style="font-size:0.65rem; color:var(--ink-muted); opacity:0.6;">No discards yet</span>'}
      </div>
    </div>`;
  }
  oppGrid.innerHTML = oppHtml;

  // Quick Chat / Emote Feed
  const chatPill = document.getElementById('table-chat-pill');
  const msgs = roomState.recentMessages || [];
  if (msgs.length > 0) {
    const latestMsg = msgs[msgs.length - 1];
    chatPill.textContent = `${latestMsg.senderName}: ${latestMsg.text}`;
    chatPill.classList.remove('hidden');
  } else {
    chatPill.classList.add('hidden');
  }

  // Center Stage & Win Prompts
  const lastDiscardEl = document.getElementById('table-last-discard');
  if (roomState.lastDiscard) {
    lastDiscardEl.innerHTML = buildTileHTML(roomState.lastDiscard.tileId, 'sm', {
      doraType,
      latest: true,
    });
    lastDiscardEl.classList.remove('hidden');
  } else {
    lastDiscardEl.classList.add('hidden');
  }

  const turnBanner = document.getElementById('table-turn-banner');
  const ronBox = document.getElementById('box-ron-actions');
  const tsumoBox = document.getElementById('box-tsumo-actions');
  ronBox.classList.add('hidden');
  tsumoBox.classList.add('hidden');

  const handIds = myHandState?.hand || [];
  const isMyTurn = roomState.phase === 'playing' && roomState.turnIndex === myIdx;

  if (roomState.phase === 'playing') {
    if (isMyTurn) {
      turnBanner.innerHTML = '<span style="color:var(--brass-bright);">Your Turn!</span> Tap a tile twice to discard.';
      if (handIds.length === 6) {
        const tsumoEval = evaluateHand(
          handIds,
          doraType,
          myIdx === roomState.dealerIndex,
          roomState.min5Required
        );
        if (tsumoEval) {
          tsumoBox.classList.remove('hidden');
          document.getElementById('btn-call-tsumo').textContent =
            `TSUMO! 自摸 (+${tsumoEval.total} pts)`;
        }
      }
    } else {
      const activeName = roomState.players[roomState.turnIndex]?.name || 'Opponent';
      turnBanner.innerHTML = `Waiting for <span style="color:var(--brass-bright);">${escapeHtml(activeName)}</span>...`;
    }
  } else if (roomState.phase === 'ron_window') {
    if (myHandState?.canRon && myHandState?.ronDecision === 'pending') {
      turnBanner.innerHTML = `<span style="color:#fca5a5;">${escapeHtml(roomState.lastDiscard?.playerName)} discarded your winning tile!</span>`;
      ronBox.classList.remove('hidden');
      document.getElementById('btn-call-ron').textContent =
        `RON! 榮和 (+${myHandState.ronScore} pts)`;
    } else {
      turnBanner.textContent = 'Pausing for call window...';
    }
  }

  // My River
  document.getElementById('my-oya-badge').classList.toggle('hidden', myIdx !== roomState.dealerIndex);
  document.getElementById('my-seat-name').textContent = me.name;
  document.getElementById('my-seat-score').textContent = String(me.score);
  const myLatest = roomState.lastDiscard && roomState.lastDiscard.playerIndex === myIdx;
  document.getElementById('my-discards-river').innerHTML =
    (me.discards || [])
      .map((dId, dIdx) =>
        buildTileHTML(dId, 'sm', {
          doraType,
          latest: myLatest && dIdx === me.discards.length - 1,
        })
      )
      .join('') || '<span style="font-size:0.68rem; color:var(--ink-muted); opacity:0.65;">Tiles you discard appear face-up here</span>';

  // Smart Tenpai Helper Bar + Per-Tile Discard Tenpai Dots
  const tenpaiBar = document.getElementById('table-tenpai-bar');
  const tenpaiDiscardIds = new Set();

  if (helperEnabled && handIds.length === 6) {
    for (let i = 0; i < handIds.length; i++) {
      const rem = handIds.filter((_, idx) => idx !== i);
      const { waits } = analyzeTenpai(
        rem,
        me.discards,
        doraType,
        myIdx === roomState.dealerIndex,
        roomState.min5Required
      );
      if (waits.length > 0) {
        tenpaiDiscardIds.add(handIds[i]);
      }
    }
  }

  let hand5ForBar = null;
  if (helperEnabled) {
    if (handIds.length === 5) {
      hand5ForBar = handIds;
    } else if (handIds.length === 6 && selectedTileId !== null && handIds.includes(selectedTileId)) {
      const pos = handIds.indexOf(selectedTileId);
      hand5ForBar = handIds.filter((_, idx) => idx !== pos);
    }
  }

  if (hand5ForBar) {
    const { waits, hasAnyFuriten } = analyzeTenpai(
      hand5ForBar,
      me.discards,
      doraType,
      myIdx === roomState.dealerIndex,
      roomState.min5Required
    );
    if (waits.length > 0) {
      tenpaiBar.classList.remove('hidden');
      const label = handIds.length === 6 ? 'Discard → Waits:' : 'Waiting on:';
      const chips = waits
        .map((w) => {
          const ptsText = w.minPts === w.maxPts ? `${w.minPts}pt` : `${w.minPts}–${w.maxPts}pt`;
          return `<span class="wait-chip ${w.isFuriten ? 'furiten' : ''}">${getTileShortLabel(w.type)} <small>${ptsText}${w.isFuriten ? '·自摸' : ''}</small></span>`;
        })
        .join('');
      document.getElementById('table-tenpai-waits').innerHTML =
        `<strong style="color:var(--brass-bright);">${label}</strong> ${chips}`;
      document.getElementById('table-furiten-flag').classList.toggle('hidden', !hasAnyFuriten);
    } else {
      tenpaiBar.classList.add('hidden');
    }
  } else {
    tenpaiBar.classList.add('hidden');
  }

  // Bottom 6-Tile Hand Dock
  const dock = document.getElementById('my-hand-dock');
  let sortedMain = sortTileIds(handIds);
  let drawnId = null;
  if (
    handIds.length === 6 &&
    myHandState?.drawnTileId !== undefined &&
    myHandState.drawnTileId !== -1 &&
    handIds.includes(myHandState.drawnTileId)
  ) {
    drawnId = myHandState.drawnTileId;
    const pos = handIds.indexOf(drawnId);
    sortedMain = sortTileIds(handIds.filter((_, i) => i !== pos));
  }

  let dockHtml = sortedMain
    .map((id) =>
      buildTileHTML(id, 'lg', {
        doraType,
        selected: selectedTileId === id,
        clickable: isMyTurn,
        tenpaiHint: isMyTurn && tenpaiDiscardIds.has(id),
        dataAttr: `data-hand-tile="${id}"`,
      })
    )
    .join('');

  if (drawnId !== null) {
    dockHtml += buildTileHTML(drawnId, 'lg', {
      doraType,
      drawn: true,
      selected: selectedTileId === drawnId,
      clickable: isMyTurn,
      tenpaiHint: isMyTurn && tenpaiDiscardIds.has(drawnId),
      dataAttr: `data-hand-tile="${drawnId}"`,
    });
  }

  dock.innerHTML = dockHtml;
  dock.querySelectorAll('[data-hand-tile]').forEach((tileEl) => {
    tileEl.addEventListener('click', () => {
      if (!isMyTurn || actionBusy) return;
      const tId = Number(tileEl.getAttribute('data-hand-tile'));
      if (selectedTileId === tId) {
        submitDiscard(tId);
      } else {
        selectedTileId = tId;
        playSfx('clack');
        renderTableView();
      }
    });
  });

  document.getElementById('btn-confirm-discard').disabled = !(isMyTurn && selectedTileId !== null);
  document.getElementById('hand-action-hint').textContent = isMyTurn
    ? selectedTileId !== null
      ? 'Tap tile again or press Discard'
      : 'Tap a tile to lift (gold dot = Tenpai)'
    : 'Watching table discards...';

  // Round Summary / Match Standings Modal
  const resultModal = document.getElementById('modal-round-result');
  if (roomState.phase === 'round_over' || roomState.phase === 'match_over') {
    renderRoundResultModal(doraType);
    resultModal.classList.remove('hidden');
  } else {
    resultModal.classList.add('hidden');
  }
}

async function submitDiscard(tileId) {
  if (actionBusy || !activeRoomCode) return;
  actionBusy = true;
  selectedTileId = null;
  playSfx('clack');
  try {
    await callRoomApi('/api/rooms/action', {
      roomCode: activeRoomCode,
      type: 'discard',
      tileId,
    });
  } catch (err) {
    showErrorAlert(err.message);
  } finally {
    actionBusy = false;
  }
}

function renderRoundResultModal(doraType) {
  const isHost = currentUser && roomState.hostUid === currentUser.uid;
  const subEl = document.getElementById('result-subtitle');
  const headEl = document.getElementById('result-heading');
  const bodyEl = document.getElementById('result-content');
  const btnNext = document.getElementById('btn-next-round');
  const waitEl = document.getElementById('result-guest-wait');
  const totalRounds = roomState.players.length * roomState.maxRotations;

  if (roomState.phase === 'match_over') {
    subEl.textContent = 'Final Table Standings';
    headEl.textContent = 'Match Complete!';
    const ranked = [...roomState.players].sort((a, b) => b.score - a.score);
    const medals = ['🥇', '🥈', '🥉', '4.', '5.'];
    bodyEl.innerHTML = ranked
      .map(
        (p, idx) => `<div class="seat-item" style="${idx === 0 ? 'border-color:var(--brass); background:hsla(41,66%,64%,0.14);' : ''}">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-size:1.1rem;">${medals[idx] || ''}</span>
            <span style="font-weight:800;">${escapeHtml(p.name)}</span>
          </div>
          <span class="tabular" style="font-size:1rem; font-weight:900; color:var(--brass-bright);">${p.score} pts</span>
        </div>`
      )
      .join('');
    btnNext.textContent = 'Play New Match';
    btnNext.classList.toggle('hidden', !isHost);
    waitEl.classList.toggle('hidden', isHost);
    return;
  }

  const res = roomState.roundResult;
  if (!res) return;

  if (res.type === 'draw') {
    subEl.textContent = `Round ${roomState.roundNumber} of ${totalRounds}`;
    headEl.textContent = 'Exhaustive Draw · 流局';
    bodyEl.innerHTML =
      '<p style="text-align:center; color:var(--ink-muted); margin:8px 0;">All central tiles were drawn with no winner. No points change hands, and the Dealer marker passes.</p>';
  } else {
    const winners = res.winners || [];
    if (res.type === 'tsumo' && winners[0]) {
      subEl.textContent = `${winners[0].winnerName} wins by Self-Draw`;
      headEl.textContent = `TSUMO! +${winners[0].evalRes.total} pts`;
    } else if (winners.length > 1) {
      subEl.textContent = `Simultaneous Ron off ${res.loserName}!`;
      headEl.textContent = `DOUBLE RON! (${winners.length} Winners)`;
    } else if (winners[0]) {
      subEl.textContent = `${winners[0].winnerName} wins off ${res.loserName}`;
      headEl.textContent = `RON! +${winners[0].evalRes.total} pts`;
    }

    const winnersHtml = winners
      .map((w) => {
        const s1 = w.evalRes.sets[0].map((id) => buildTileHTML(id, 'md', { doraType })).join('');
        const s2 = w.evalRes.sets[1].map((id) => buildTileHTML(id, 'md', { doraType })).join('');
        const lines = w.evalRes.items
          .map(
            (it) => `<div style="display:flex; justify-content:space-between; font-size:0.74rem; ${it.highlight ? 'color:var(--brass-bright); font-weight:800;' : ''}">
              <span>${escapeHtml(it.label)}</span>
              <span class="tabular" style="font-weight:700;">+${it.pts}</span>
            </div>`
          )
          .join('');
        return `<div class="table-panel" style="padding:10px; display:flex; flex-direction:column; gap:8px;">
          <div style="font-size:0.76rem; font-weight:800; color:var(--brass-bright); text-align:center;">
            ${escapeHtml(w.winnerName)} · ${w.evalRes.total} pts
          </div>
          <div style="display:flex; justify-content:center; gap:12px;">
            <div style="display:flex; gap:4px;">${s1}</div>
            <div style="display:flex; gap:4px;">${s2}</div>
          </div>
          <div style="display:flex; flex-direction:column; gap:3px; padding-top:4px; border-top:1px solid rgba(255,255,255,0.1);">
            ${lines}
          </div>
        </div>`;
      })
      .join('');

    const transfersHtml = (res.transfers || [])
      .map((t) => {
        const color = t.delta > 0 ? '#6ee7b7' : t.delta < 0 ? '#fca5a5' : 'var(--ink-muted)';
        return `<div style="display:flex; justify-content:space-between; font-size:0.76rem; padding:4px 0; border-bottom:1px solid rgba(255,255,255,0.07);">
          <span style="font-weight:700;">${escapeHtml(t.name)}</span>
          <span class="tabular">
            <strong style="color:${color}; margin-right:8px;">${t.delta > 0 ? `+${t.delta}` : t.delta}</strong>
            <strong style="color:var(--brass-bright);">${t.newScore} pts</strong>
          </span>
        </div>`;
      })
      .join('');

    bodyEl.innerHTML = `${winnersHtml}<div class="table-panel" style="padding:9px 11px;">${transfersHtml}</div>`;
  }

  btnNext.textContent =
    roomState.roundNumber >= totalRounds ? 'View Final Standings' : 'Deal Next Round';
  btnNext.classList.toggle('hidden', !isHost);
  waitEl.classList.toggle('hidden', isHost);
}

// ============================================================================
// 10. INTERACTIVE 6-TILE HAND CALCULATOR (NO LOGIN REQUIRED)
// ============================================================================
let sandboxIds = [0, 5, 9, 24, 29, 33]; // Red 1s, 2s, 3s + Red 7s, 8s, 9s (Chanta + 2 Red = 6 pts!)
const sandboxDoraType = 7;

function renderRulesSandbox() {
  const slotsEl = document.getElementById('sandbox-hand-slots');
  const outEl = document.getElementById('sandbox-eval-output');
  const paletteEl = document.getElementById('sandbox-tile-palette');

  slotsEl.innerHTML =
    sandboxIds
      .map((id, idx) =>
        buildTileHTML(id, 'sm', {
          doraType: sandboxDoraType,
          clickable: true,
          dataAttr: `data-remove-sandbox="${idx}"`,
        })
      )
      .join('') || '<span style="font-size:0.72rem; color:var(--ink-muted);">Tap 6 tiles below (Dora = 7s ★)</span>';

  slotsEl.querySelectorAll('[data-remove-sandbox]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.getAttribute('data-remove-sandbox'));
      sandboxIds.splice(idx, 1);
      playSfx('clack');
      renderRulesSandbox();
    });
  });

  if (sandboxIds.length < 6) {
    outEl.textContent = `Select ${6 - sandboxIds.length} more tile(s) (Sample Dora: 7s ★)`;
    outEl.style.color = 'var(--ink-muted)';
  } else {
    const res = evaluateHand(sandboxIds, sandboxDoraType, false, true);
    if (res) {
      outEl.textContent = `WINNING HAND: ${res.total} pts — ${res.items.map((i) => `${i.label.split(' · ')[0]} (+${i.pts})`).join(', ')}`;
      outEl.style.color = '#6ee7b7';
    } else {
      const rawNoMin = evaluateHand(sandboxIds, sandboxDoraType, false, false);
      outEl.textContent = rawNoMin
        ? `Only ${rawNoMin.total} pts — needs at least 5 pts to win!`
        : 'Not two valid 3-tile sets (Sequence or Triplet). Tap a tile above to swap.';
      outEl.style.color = '#fca5a5';
    }
  }

  // Representative 20 tiles (normal + red variants)
  const sampleIds = [0, 1, 4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28, 29, 32, 33, 36, 40];
  const usedSet = new Set(sandboxIds);
  paletteEl.innerHTML = sampleIds
    .map((id) =>
      buildTileHTML(id, 'xs', {
        doraType: sandboxDoraType,
        clickable: true,
        dataAttr: `data-add-sandbox="${id}"`,
      })
    )
    .join('');

  paletteEl.querySelectorAll('[data-add-sandbox]').forEach((el) => {
    el.addEventListener('click', () => {
      if (sandboxIds.length >= 6) sandboxIds.shift();
      let candidate = Number(el.getAttribute('data-add-sandbox'));
      // Allow picking duplicate non-red copies up to 3
      const baseTile = getTile(candidate);
      if (usedSet.has(candidate)) {
        const alt = ALL_TILES.find((t) => t.type === baseTile.type && !sandboxIds.includes(t.id));
        if (alt) candidate = alt.id;
      }
      sandboxIds.push(candidate);
      playSfx('clack');
      renderRulesSandbox();
    });
  });
}

// ============================================================================
// 11. DOM EVENT WIRING & INITIAL BOOT
// ============================================================================
function bindEvents() {
  // Hero decorative tiles (1s sparrow, 2s, 3s, Red 5s, 發, 中)
  const heroIds = [1, 5, 9, 16, 36, 40];
  document.getElementById('hero-preview-tiles').innerHTML = heroIds
    .map((id) => buildTileHTML(id, 'sm'))
    .join('');

  document.getElementById('btn-dismiss-error').addEventListener('click', () => showErrorAlert(''));

  document.getElementById('btn-auth-toggle').addEventListener('click', async () => {
    if (auth.currentUser) {
      leaveTableToHome();
      await signOut(auth);
      showToast('Signed out');
    } else {
      await ensureSignedIn();
    }
  });

  document.getElementById('btn-save-prefs').addEventListener('click', () => {
    savePlayerPrefsToFirestore(false);
  });

  // Tabs
  const tabFriends = document.getElementById('tab-friends');
  const tabSolo = document.getElementById('tab-solo');
  const panelFriends = document.getElementById('panel-friends');
  const panelSolo = document.getElementById('panel-solo');

  tabFriends.addEventListener('click', () => {
    tabFriends.classList.add('active');
    tabSolo.classList.remove('active');
    panelFriends.classList.remove('hidden');
    panelSolo.classList.add('hidden');
  });

  tabSolo.addEventListener('click', () => {
    tabSolo.classList.add('active');
    tabFriends.classList.remove('active');
    panelSolo.classList.remove('hidden');
    panelFriends.classList.add('hidden');
  });

  // Home Room Actions
  document.getElementById('btn-create-room').addEventListener('click', handleCreateFriendRoom);
  document.getElementById('btn-join-room').addEventListener('click', () => handleJoinFriendRoom());
  document.getElementById('input-room-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleJoinFriendRoom();
  });
  document.getElementById('btn-start-solo').addEventListener('click', handleStartSoloTable);

  // Lobby Controls
  document.getElementById('btn-share-native').addEventListener('click', () => {
    const url = getShareableInviteUrl();
    if (navigator.share) {
      navigator
        .share({
          title: 'Suzume-Jong (すずめ雀)',
          text: `Join my Suzume-Jong table! Room Code: ${activeRoomCode}`,
          url,
        })
        .catch(() => {});
    } else {
      copyText(url, 'Invite link copied!');
    }
  });
  document.getElementById('btn-copy-link').addEventListener('click', () => {
    copyText(getShareableInviteUrl(), 'Invite link copied!');
  });
  document.getElementById('btn-copy-code').addEventListener('click', () => {
    if (activeRoomCode) copyText(activeRoomCode, `Room code ${activeRoomCode} copied!`);
  });

  document.getElementById('select-lobby-rotations').addEventListener('change', (e) => {
    callRoomApi('/api/rooms/settings', {
      roomCode: activeRoomCode,
      maxRotations: Number(e.target.value),
    }).catch((err) => showErrorAlert(err.message));
  });

  document.getElementById('btn-lobby-min5').addEventListener('click', () => {
    if (!roomState) return;
    callRoomApi('/api/rooms/settings', {
      roomCode: activeRoomCode,
      min5Required: !roomState.min5Required,
    }).catch((err) => showErrorAlert(err.message));
  });

  document.getElementById('btn-lobby-add-bot').addEventListener('click', () => {
    callRoomApi('/api/rooms/bot', {
      roomCode: activeRoomCode,
      action: 'add',
    }).catch((err) => showErrorAlert(err.message));
  });

  document.getElementById('btn-lobby-start').addEventListener('click', () => {
    callRoomApi('/api/rooms/start', { roomCode: activeRoomCode }).catch((err) =>
      showErrorAlert(err.message)
    );
  });

  document.getElementById('btn-lobby-leave').addEventListener('click', leaveTableToHome);

  // Table Controls
  document.getElementById('btn-table-room-code').addEventListener('click', () => {
    copyText(getShareableInviteUrl(), 'Invite link copied!');
  });

  document.getElementById('btn-table-helper').addEventListener('click', () => {
    helperEnabled = !helperEnabled;
    syncToggleButtonsUI();
    renderTableView();
    if (auth.currentUser) savePlayerPrefsToFirestore(true);
  });

  document.getElementById('btn-table-emote').addEventListener('click', () => {
    document.getElementById('table-emote-drawer').classList.toggle('hidden');
  });

  document.querySelectorAll('[data-emote]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const text = chip.getAttribute('data-emote');
      document.getElementById('table-emote-drawer').classList.add('hidden');
      if (activeRoomCode) {
        callRoomApi('/api/rooms/emote', { roomCode: activeRoomCode, text }).catch(() => {});
      }
    });
  });

  const toggleSound = () => {
    soundEnabled = !soundEnabled;
    syncToggleButtonsUI();
    if (auth.currentUser) savePlayerPrefsToFirestore(true);
  };
  document.getElementById('btn-sound-home').addEventListener('click', toggleSound);
  document.getElementById('btn-table-sound').addEventListener('click', toggleSound);

  document.getElementById('btn-table-exit').addEventListener('click', leaveTableToHome);

  // Game Actions
  document.getElementById('btn-confirm-discard').addEventListener('click', () => {
    if (selectedTileId !== null) submitDiscard(selectedTileId);
  });

  document.getElementById('btn-call-tsumo').addEventListener('click', async () => {
    if (actionBusy || !activeRoomCode) return;
    actionBusy = true;
    try {
      await callRoomApi('/api/rooms/action', { roomCode: activeRoomCode, type: 'tsumo' });
    } catch (err) {
      showErrorAlert(err.message);
    } finally {
      actionBusy = false;
    }
  });

  document.getElementById('btn-call-ron').addEventListener('click', async () => {
    if (actionBusy || !activeRoomCode) return;
    actionBusy = true;
    try {
      await callRoomApi('/api/rooms/action', { roomCode: activeRoomCode, type: 'ron' });
    } catch (err) {
      showErrorAlert(err.message);
    } finally {
      actionBusy = false;
    }
  });

  document.getElementById('btn-pass-ron').addEventListener('click', async () => {
    if (actionBusy || !activeRoomCode) return;
    actionBusy = true;
    try {
      await callRoomApi('/api/rooms/action', { roomCode: activeRoomCode, type: 'pass' });
    } catch (err) {
      showErrorAlert(err.message);
    } finally {
      actionBusy = false;
    }
  });

  document.getElementById('btn-next-round').addEventListener('click', async () => {
    if (actionBusy || !activeRoomCode) return;
    actionBusy = true;
    try {
      await callRoomApi('/api/rooms/next', { roomCode: activeRoomCode });
    } catch (err) {
      showErrorAlert(err.message);
    } finally {
      actionBusy = false;
    }
  });

  // Rules & Hand Calculator Modal
  const openRules = () => {
    renderRulesSandbox();
    document.getElementById('modal-rules').classList.remove('hidden');
  };
  const closeRules = () => document.getElementById('modal-rules').classList.add('hidden');
  document.getElementById('btn-open-rules-top').addEventListener('click', openRules);
  document.getElementById('btn-open-rules-bottom').addEventListener('click', openRules);
  document.getElementById('btn-table-rules').addEventListener('click', openRules);
  document.getElementById('btn-close-rules').addEventListener('click', closeRules);
  document.getElementById('btn-got-it-rules').addEventListener('click', closeRules);

  // Check ?room=XXXX invite link parameter
  const roomParam = new URLSearchParams(window.location.search).get('room');
  if (roomParam && /^[A-Za-z2-9]{4}$/.test(roomParam.trim())) {
    const cleanCode = roomParam.trim().toUpperCase();
    document.getElementById('input-room-code').value = cleanCode;
    showToast(`Invited to Room ${cleanCode} — tap Join Friend's Table!`);
  }
}

bindEvents();
