// The app shell: start screen, camera setup, scanning, class levels, Fix colours,
// controls and the game loop. Everything game-specific lives in js/games/.

import { computeHomography, warpImage } from './core/homography.js';
import { detectLevel, sampleColours, colourAt, DEFAULT_VISION, LEGACY_TYPES } from './core/vision.js';
import { COLOUR_INFO, COLOUR_IDS, buildCleanImage, drawOutlines } from './core/colours.js';
import { Effects, Sfx } from './core/effects.js';
import { drawHud } from './core/hud.js';
import { WebcamSource, ImageSource, listCameras, loadImageFile } from './core/camera.js';
import * as Library from './core/library.js';
import { readFiles, flattenPage, flattenPlain, rotateCanvas, shrink } from './core/importer.js';
import { findCornerMarks } from './core/markers.js';
import { TouchControls } from './core/touch.js';
import { Input, GAME_KEYS, padButtonsPressed } from './core/input.js';
import { GAMES, COMING_SOON, getGame } from './games/index.js';
import { Projector } from './core/projector.js';

// The game world is the flattened paper, in "paper pixels" (A-series ratio).
const WORLD_W = 1000;
const WORLD_H = 707;
const SCAN_INTERVAL_MS = 120;
const STORE_KEY = 'paper-platformer.calibration.v2';
const SETTINGS_KEY = 'paper-platformer.settings.v1';
const STEP_MS = 1000 / 60;
const LAST_GAME_KEY = 'paper-arcade.game';

const VERSION = '2026-12-18.2';
const $ = (id) => document.getElementById(id);
document.getElementById('version').textContent = `Version ${VERSION}`;

const app = {
  source: null,
  corners: [],            // drawing-area corners in camera pixels, ordered TL, TR, BR, BL
  H: null,                // paper -> camera homography
  mode: 'build',          // build | play
  view: 'camera',         // camera | clean
  vision: { ...DEFAULT_VISION, samples: [] },
  orient: { rotate: 0, flipH: false, flipV: false },
  gameDef: GAMES[0],       // the chosen game module (js/games/…)
  gameSettings: {},       // per game: { [gameId]: { settingId: value } }
  touchMode: 'auto',      // on-screen controls: auto | on | off
  zoom: 'auto',           // zoomed-in view while playing: auto (touch screens) | on | off
  cam: { x: 500, y: 350, lead: 0 },   // the zoomed view's centre, in paper pixels
  sawTouch: false,        // a finger has touched the screen this session
  currentLevelId: null,   // set while playing a saved level
  levelIds: [],           // the library order, for previous / next
  fixing: false,          // Fix colours mode
  fixUndo: [],            // number of samples added by each fix, for undo
  pendingFix: null,       // { x, y, samples } waiting for the teacher to choose a type
  det: null,              // latest detection result
  session: null,          // the game being played (null while building)
  start: { x: 80, y: 560 },
  effects: new Effects(),
  sfx: new Sfx(),
  rawImg: new ImageData(WORLD_W, WORLD_H),     // the camera's view of the level area, as it comes
  paperImg: new ImageData(WORLD_W, WORLD_H),   // ...after brightness and contrast (what's scanned and shown)
  adjust: { bright: 0, contrast: 1 },
  paperCanvas: Object.assign(document.createElement('canvas'), { width: WORLD_W, height: WORLD_H }),
  cleanCanvas: document.createElement('canvas'),
  lastScan: 0,
  projMode: false,        // projector mode: the game is projected onto the board
  challengeId: '',        // the class challenge (see the game's challenges), '' for free build
};
app.paperCtx = app.paperCanvas.getContext('2d');

// ---------------------------------------------------------------- settings
function loadSettings() {
  try {
    const st = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (!st) return;
    if (st.orient) app.orient = { ...app.orient, ...st.orient };
    // Older versions stored fixes by platformer meaning (e.g. 'solid'); convert them to colours.
    if (Array.isArray(st.samples)) app.vision.samples = st.samples.map((x) => ({ ...x, type: LEGACY_TYPES[x.type] || x.type }));
    if (st.colourMatch) app.vision.colourMatch = st.colourMatch;
    if (st.minArea) app.vision.minArea = st.minArea;
    if (st.adjust) app.adjust = { bright: +st.adjust.bright || 0, contrast: +st.adjust.contrast || 1 };
    if (st.gameSettings && typeof st.gameSettings === 'object') app.gameSettings = st.gameSettings;
    else if (st.lives) app.gameSettings = { platformer: { lives: String(st.lives) } };
    if (['auto', 'on', 'off'].includes(st.touchMode)) app.touchMode = st.touchMode;
    if (['auto', 'on', 'off'].includes(st.zoom)) app.zoom = st.zoom;
    if (typeof st.challenge === 'string') app.challengeId = st.challenge;
  } catch { /* storage unavailable */ }
}
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      orient: app.orient, samples: app.vision.samples, colourMatch: app.vision.colourMatch, minArea: app.vision.minArea, adjust: app.adjust,
      gameSettings: app.gameSettings, touchMode: app.touchMode, zoom: app.zoom, challenge: app.challengeId,
    }));
  } catch { /* storage unavailable */ }
}
loadSettings();

// ---------------------------------------------------------------- choosing a game
// Colours the current game uses, in the standard order.
const usedColours = () => COLOUR_IDS.filter((c) => app.gameDef.colours[c]);

function settingsFor(game) {
  const saved = app.gameSettings[game.id] || {};
  const out = {};
  for (const st of game.settings || []) out[st.id] = saved[st.id] ?? st.value;
  return out;
}

function chooseGame(id, { remember = true } = {}) {
  app.gameDef = getGame(id);
  if (remember) { try { localStorage.setItem(LAST_GAME_KEY, app.gameDef.id); } catch { /* ignore */ } }
  const g = app.gameDef;
  document.title = `${g.name} · Paper Arcade`;
  document.querySelectorAll('.game-card[data-game]').forEach((c) => c.setAttribute('aria-checked', String(c.dataset.game === g.id)));
  $('game-tagline').textContent = g.tagline;
  // Colour key on the start screen
  $('legend').innerHTML = '';
  for (const c of usedColours()) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="chip ${c}"></span><b>${COLOUR_INFO[c].name}</b> <span></span>`;
    li.lastElementChild.textContent = g.colours[c].toLowerCase();
    $('legend').appendChild(li);
  }
  // Toolbar counts
  $('legend-mini').innerHTML = '';
  for (const c of usedColours()) {
    const li = document.createElement('li');
    li.title = `${COLOUR_INFO[c].name}: ${g.colours[c]}`;
    li.innerHTML = `<span class="chip ${c}"></span><span id="n-${c}">0</span>`;
    $('legend-mini').appendChild(li);
  }
  // Fix colours menu: every colour, labelled with what it means in this game
  $('fix-items').innerHTML = '';
  for (const c of COLOUR_IDS) {
    const b = document.createElement('button');
    b.setAttribute('role', 'menuitem');
    b.dataset.type = c;
    b.innerHTML = `<span class="chip ${c}"></span><span></span>`;
    b.lastElementChild.textContent = g.colours[c] ? `${COLOUR_INFO[c].name}: ${g.colours[c]}` : `${COLOUR_INFO[c].name} (not used in this game)`;
    b.addEventListener('click', () => applyFix(c));
    $('fix-items').appendChild(b);
  }
  // Game options under Tune
  const box = $('game-settings');
  box.innerHTML = '';
  const current = settingsFor(g);
  for (const st of g.settings || []) {
    const label = document.createElement('label');
    label.className = 'slider';
    label.textContent = st.label + ' ';
    const sel = document.createElement('select');
    for (const [v, text] of st.options) {
      const o = document.createElement('option');
      o.value = v; o.textContent = text;
      sel.appendChild(o);
    }
    sel.value = current[st.id];
    sel.addEventListener('change', () => {
      app.gameSettings[g.id] = { ...(app.gameSettings[g.id] || {}), [st.id]: sel.value };
      saveSettings();
      if (app.session) setMode('play');   // restart with the new setting
    });
    label.appendChild(sel);
    box.appendChild(label);
  }
  $('lib-title').textContent = `Class levels: ${g.name}`;
  $('tb-a-lbl').textContent = g.buttons?.a || '';
  $('tb-b-lbl').textContent = g.buttons?.b || '';
  app.start = { ...g.defaultStart };
  renderChallengeMenu();
}

function renderGamePicker() {
  const box = $('game-picker');
  box.innerHTML = '';
  for (const g of GAMES) {
    const b = document.createElement('button');
    b.className = 'game-card';
    b.dataset.game = g.id;
    b.setAttribute('role', 'radio');
    b.innerHTML = `<span class="g-icon" aria-hidden="true">${g.icon}</span><span class="g-name"></span>`;
    b.querySelector('.g-name').textContent = g.name;
    b.addEventListener('click', () => chooseGame(g.id));
    box.appendChild(b);
  }
  for (const g of COMING_SOON) {
    const b = document.createElement('button');
    b.className = 'game-card';
    b.disabled = true;
    b.title = g.tagline;
    b.innerHTML = `<span class="g-icon" aria-hidden="true">${g.icon}</span><span class="g-name"></span><span class="g-soon">Coming soon</span>`;
    b.querySelector('.g-name').textContent = g.name;
    box.appendChild(b);
  }
}
renderGamePicker();
{
  // ?game=… in the link picks the game (handy for sharing); otherwise the last one used.
  let id = new URLSearchParams(location.search).get('game');
  if (!id) { try { id = localStorage.getItem(LAST_GAME_KEY); } catch { /* ignore */ } }
  chooseGame(id || GAMES[0].id, { remember: false });
}

// ---------------------------------------------------------------- screens
const isActive = (id) => $(id).classList.contains('active');
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  if (id === 'play') resizeGame();
  if (id === 'setup') { resizeSetup(); updateFreezeButtons(); }
  if (id === 'library') renderLibrary();
}
document.querySelectorAll('[data-goto]').forEach((b) =>
  b.addEventListener('click', () => { stopSource(); show(b.dataset.goto); }));

function stopSource() {
  if (app.source) app.source.stop();
  app.source = null;
}

// ---------------------------------------------------------------- start screen
// Phones: go full screen and stay landscape, so the screen doesn't spin round
// while the phone points down at the paper. (Android allows this; iPhones and
// iPads don't, so they get a tip to use rotation lock instead.)
const smallTouch = () => window.matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820;
function holdLandscape() {
  if (!smallTouch()) return;
  const full = document.fullscreenElement ? Promise.resolve()
    : document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
  Promise.resolve(full)
    .then(() => (screen.orientation?.lock ? screen.orientation.lock('landscape') : Promise.reject()))
    .then(() => { $('rotate-tip').hidden = true; })
    .catch(() => { $('rotate-tip').hidden = false; });
}

$('btn-screen').addEventListener('click', async () => {
  holdLandscape();
  setProjMode(false);
  show('setup');
  $('step-camera').hidden = false;
  $('camera-select').closest('.field').hidden = false;
  $('btn-lock').hidden = false;
  await startWebcam();
});

$('btn-demo').addEventListener('click', () => {
  setProjMode(false);
  const demo = app.gameDef.makeDemo();
  app.source = new ImageSource(demo.canvas);
  app.start = demo.start;
  updateOrientButtons();
  $('step-camera').hidden = true;
  setCorners(demo.corners);
  show('setup');
});

$('photo-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const img = await loadImageFile(file);
  setProjMode(false);
  app.source = new ImageSource(img);
  $('step-camera').hidden = false;
  $('camera-select').closest('.field').hidden = true;
  $('btn-lock').hidden = true;
  updateOrientButtons();
  setCorners([]);
  app.currentLevelId = null;
  show('setup');
  findMarks(true);
  e.target.value = '';
});
document.querySelector('label[for="photo-input"]').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('photo-input').click(); }
});

// ---------------------------------------------------------------- camera
async function startWebcam(deviceId) {
  const status = $('lock-status');
  status.className = 'status';
  status.textContent = 'Starting camera…';
  try {
    if (!app.source || app.source.kind !== 'webcam') {
      stopSource();
      app.source = new WebcamSource($('video'));
    }
    await app.source.start(deviceId);
    app.source.setOrientation(app.orient);
    updateOrientButtons();
    updateFreezeButtons();
    status.textContent = '';
    await fillCameraList(deviceId);
    loadSavedCorners();
    resizeSetup();
    if (app.corners.length < 4 && !app.projMode) setTimeout(() => findMarks(true), 600);
  } catch (err) {
    status.className = 'status warn';
    status.textContent = err.name === 'NotAllowedError'
      ? 'Camera permission was blocked. Allow the camera in the address bar, then reload.'
      : 'Could not start the camera: ' + err.message;
  }
}

async function fillCameraList(selectedId) {
  const sel = $('camera-select');
  const cams = await listCameras();
  const current = selectedId || app.source.stream?.getVideoTracks()[0]?.getSettings().deviceId;
  sel.innerHTML = '';
  cams.forEach((c, i) => {
    const o = document.createElement('option');
    o.value = c.deviceId;
    o.textContent = c.label || `Camera ${i + 1}`;
    if (c.deviceId === current) o.selected = true;
    sel.appendChild(o);
  });
}
$('camera-select').addEventListener('change', (e) => startWebcam(e.target.value));

$('btn-lock').addEventListener('click', async () => {
  const status = $('lock-status');
  const res = await app.source.lockColours();
  status.className = 'status ' + (res.ok ? 'ok' : 'warn');
  status.textContent = res.msg;
});

// ---------------------------------------------------------------- holding the picture still
function updateFreezeButtons() {
  const cam = app.source?.kind === 'webcam';
  const frozen = !!app.source?.frozen;
  $('btn-freeze').hidden = !cam || app.projMode;
  $('btn-freeze').setAttribute('aria-pressed', String(frozen));
  $('btn-freeze').textContent = frozen ? '🎥 Back to live' : '📸 Hold picture';
  $('btn-snap').hidden = !cam || app.mode === 'play' || app.projMode;
  $('btn-snap').textContent = frozen ? '🎥 Live' : '📸 Snap';
}
$('btn-freeze').addEventListener('click', () => {
  if (!app.source?.freeze) return;
  if (app.source.frozen) app.source.unfreeze();
  else { app.source.freeze(); if (app.corners.length < 4) findMarks(true); }
  updateFreezeButtons();
});
// While building: snap a still picture of the drawing (and find the sheet's
// corners again, in case the phone moved), or go back to the live camera.
$('btn-snap').addEventListener('click', (e) => {
  e.currentTarget.blur();
  if (!app.source?.freeze) return;
  if (app.source.frozen) {
    app.source.unfreeze();
    toast('Live camera', 1200);
  } else {
    app.source.freeze();
    const pts = findCornerMarks(app.source.capture());
    if (pts) { setCorners(pts); useCorners(); }
    toast(pts ? 'Picture held ✓ (found the sheet corners)' : 'Picture held ✓', 1800);
  }
  scan(true);
  updateFreezeButtons();
});
// The camera picture changed shape (a phone turned): the corners no longer line up.
function cameraTurned() {
  app.source.sizeChanged = false;
  if (app.projMode) {
    const had = app.corners.length === 4;
    setCorners([]);
    resizeSetup();
    if (!had) return;   // the camera just started up: nothing to redo
    projStatus('The camera picture changed. Press Line up again.', 'warn');
    if (isActive('play')) toast('The camera picture changed. Press ⚙ Setup and Line up again.', 3500);
    return;
  }
  if (isActive('setup')) {
    setCorners([]);
    resizeSetup();
    findMarks(true);
  } else if (isActive('play')) {
    const pts = findCornerMarks(app.source.capture());
    if (pts) { setCorners(pts); useCorners(); scan(true); }
    else toast('The camera picture turned. Press ⚙ Setup to set the corners again.', 3500);
  }
}

// ---------------------------------------------------------------- orientation
function updateOrientButtons() {
  const o = app.source?.orient || app.orient;
  $('btn-fliph').setAttribute('aria-pressed', String(!!o.flipH));
  $('btn-flipv').setAttribute('aria-pressed', String(!!o.flipV));
  $('btn-rotate').textContent = `⟳ Rotate${o.rotate ? ` (${o.rotate}°)` : ''}`;
}
function changeOrientation(change) {
  if (!app.source) return;
  const o = { ...app.source.orient };
  if (change === 'rotate') o.rotate = (o.rotate + 90) % 360;
  if (change === 'flipH') o.flipH = !o.flipH;
  if (change === 'flipV') o.flipV = !o.flipV;
  app.source.setOrientation(o);
  if (app.source.kind === 'webcam') { app.orient = o; saveSettings(); }
  setCorners([]);            // the old corners no longer line up
  loadSavedCorners();
  if (app.projMode && projector.cal) projStatus('Camera view changed. Press Line up again (it only takes a second).', 'warn');
  if (app.projMode) renderWizard();
  resizeSetup();
  updateOrientButtons();
  updateFreezeButtons();
}
$('btn-rotate').addEventListener('click', () => changeOrientation('rotate'));
$('btn-fliph').addEventListener('click', () => changeOrientation('flipH'));
$('btn-flipv').addEventListener('click', () => changeOrientation('flipV'));

// ---------------------------------------------------------------- corners
function orderCorners(pts) {
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let tl = 0;
  sorted.forEach((p, i) => { if (p.x + p.y < sorted[tl].x + sorted[tl].y) tl = i; });
  return [...sorted.slice(tl), ...sorted.slice(0, tl)];
}

// keepOrder: the points are already top-left, top-right, bottom-right,
// bottom-left of the level (projector line-up, which also knows when the camera
// is mirrored or turned), so don't sort them by where they are in the picture.
function setCorners(pts, keepOrder = false) {
  app.corners = pts.length === 4 && !keepOrder ? orderCorners(pts) : pts;
  $('corner-count').textContent = `${app.corners.length} of 4 corners`;
  $('btn-play').disabled = app.corners.length !== 4;
  if (app.projMode && app.corners.length < 4 && app.wiz) { app.wiz.line = false; app.wiz.restored = false; }
  if (app.projMode && app.wiz) renderWizard();
}

function loadSavedCorners() {
  if (app.projMode) { $('btn-saved-corners').hidden = true; return; }
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    const ok = saved && app.source.kind === 'webcam' && saved.w === app.source.width && saved.h === app.source.height
      && saved.corners?.length === 4 && JSON.stringify(saved.orient) === JSON.stringify(app.source.orient);
    $('btn-saved-corners').hidden = !ok;
    if (ok && app.corners.length === 0) {
      setCorners(saved.corners);
      if (saved.start) app.start = saved.start;
    }
  } catch { /* storage unavailable */ }
}
function saveSetup() {
  if (app.source?.kind !== 'webcam' || app.projMode) return;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      w: app.source.width, h: app.source.height, orient: app.source.orient, corners: app.corners, start: app.start,
    }));
  } catch { /* storage unavailable */ }
}

$('btn-reset-corners').addEventListener('click', () => setCorners([]));
$('btn-saved-corners').addEventListener('click', () => {
  try { setCorners(JSON.parse(localStorage.getItem(STORE_KEY)).corners); } catch { /* ignore */ }
});

const setupCanvas = $('setup-canvas');
const setupCtx = setupCanvas.getContext('2d');
let dragging = -1;

function resizeSetup() {
  if (!app.source) return;
  setupCanvas.width = app.source.width;
  setupCanvas.height = app.source.height;
}
function setupPoint(e) {
  const r = setupCanvas.getBoundingClientRect();
  return {
    x: ((e.clientX - r.left) / r.width) * setupCanvas.width,
    y: ((e.clientY - r.top) / r.height) * setupCanvas.height,
    scale: setupCanvas.width / r.width,
  };
}
setupCanvas.addEventListener('pointerdown', (e) => {
  if (!app.source) return;
  const p = setupPoint(e);
  if (app.projMode) { projectorSetupClick(e, p); return; }
  const hit = app.corners.findIndex((c) => Math.hypot(c.x - p.x, c.y - p.y) < 22 * p.scale);
  if (hit >= 0) {
    dragging = hit;
    setupCanvas.setPointerCapture(e.pointerId);
  } else if (app.corners.length < 4) {
    setCorners([...app.corners, { x: p.x, y: p.y }]);
  }
});
setupCanvas.addEventListener('pointermove', (e) => {
  if (dragging < 0) return;
  const p = setupPoint(e);
  app.corners[dragging] = { x: p.x, y: p.y };
});
setupCanvas.addEventListener('pointerup', () => {
  if (dragging >= 0 && app.corners.length === 4) {
    if (app.projMode) { setCorners(app.corners, true); useCorners(); rememberProjector(); updateProjectorUI(); }   // keep 1-2-3-4 order
    else setCorners(app.corners);
  }
  dragging = -1;
});

function drawSetup() {
  if (!app.source) return;
  const ctx = setupCtx;
  if (setupCanvas.width !== app.source.width || setupCanvas.height !== app.source.height) resizeSetup();
  ctx.drawImage(app.source.draw(), 0, 0, setupCanvas.width, setupCanvas.height);
  const scale = setupCanvas.width / (setupCanvas.getBoundingClientRect().width || 1);
  const cs = app.corners;
  if (cs.length >= 2) {
    ctx.beginPath();
    cs.forEach((c, i) => (i ? ctx.lineTo(c.x, c.y) : ctx.moveTo(c.x, c.y)));
    if (cs.length === 4) ctx.closePath();
    ctx.lineWidth = 3 * scale;
    ctx.strokeStyle = '#19c3ff';
    ctx.stroke();
    if (cs.length === 4) { ctx.fillStyle = 'rgba(25,195,255,0.12)'; ctx.fill(); }
  }
  if (app.manualAlign && cs.length < 4) {
    // Say which corner to click next, on the picture itself.
    const t = `Click corner ${cs.length + 1} (${MANUAL_STEPS[cs.length]} of the bright frame)`;
    ctx.save();
    ctx.font = `bold ${16 * scale}px system-ui, sans-serif`;
    const tw = ctx.measureText(t).width + 24 * scale;
    ctx.fillStyle = 'rgba(3,38,54,0.85)';
    ctx.fillRect((setupCanvas.width - tw) / 2, 10 * scale, tw, 34 * scale);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(t, setupCanvas.width / 2, 27 * scale);
    ctx.restore();
  }
  const labels = app.projMode ? ['1', '2', '3', '4'] : ['TL', 'TR', 'BR', 'BL'];
  cs.forEach((c, i) => {
    ctx.beginPath();
    ctx.arc(c.x, c.y, 12 * scale, 0, Math.PI * 2);
    ctx.fillStyle = '#19c3ff';
    ctx.fill();
    ctx.lineWidth = 3 * scale;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    if (cs.length === 4 || app.projMode) {
      ctx.fillStyle = '#032636';
      ctx.font = `bold ${10 * scale}px system-ui`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(labels[i], c.x, c.y);
    }
  });
}

$('btn-play').addEventListener('click', () => {
  if (!app.projMode) setCorners(app.corners);   // projector corners are already in order
  saveSetup();
  app.currentLevelId = null;
  updateLevelNav();
  useCorners();
  show('play');
  setMode('build');
  scan(true);
});

// Map the paper onto the four corners.
function useCorners() {
  const paper = [{ x: 0, y: 0 }, { x: WORLD_W, y: 0 }, { x: WORLD_W, y: WORLD_H }, { x: 0, y: WORLD_H }];
  app.H = computeHomography(paper, app.corners);
  saveSetup();
}

// Look for the printed sheet's four corner squares and use them as the corners.
function findMarks(quiet = false) {
  if (!app.source) return false;
  const pts = findCornerMarks(app.source.capture());
  if (pts) {
    setCorners(pts);
    toast('Found the corner marks on the level sheet ✓');
    return true;
  }
  if (!quiet) toast('Couldn’t see all four corner squares. Check they’re in view, or click the corners instead.', 3500);
  return false;
}
$('btn-find-marks').addEventListener('click', () => findMarks(false));

// ---------------------------------------------------------------- scanning
function scan(force = false) {
  const now = performance.now();
  if (!force && now - app.lastScan < SCAN_INTERVAL_MS) return;
  app.lastScan = now;
  const frame = app.source.capture();
  warpImage(frame, app.H, WORLD_W, WORLD_H, app.rawImg);
  // Brightness and contrast are for the live camera; saved levels already have them.
  if (app.source.kind === 'webcam') adjustImage(app.rawImg, app.paperImg, app.adjust);
  else app.paperImg.data.set(app.rawImg.data);
  app.paperCtx.putImageData(app.paperImg, 0, 0);
  checkCleanupOwner();
  app.det = detectLevel(app.paperImg, { ...app.vision, ref: currentRef() });
  buildCleanImage(app.det, app.cleanCanvas, usedColours());
  for (const c of usedColours()) { const el = $('n-' + c); if (el) el.textContent = app.det.counts[c]; }
}

// Brightness (-80..80) and contrast (0.5..2.5) on a copy of the picture.
function adjustImage(src, dst, { bright, contrast }) {
  if (!bright && contrast === 1) { dst.data.set(src.data); return; }
  const key = bright + '|' + contrast;
  if (adjustImage.key !== key) {
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) lut[v] = (v - 128) * contrast + 128 + bright;
    adjustImage.lut = lut;
    adjustImage.key = key;
  }
  const lut = adjustImage.lut, a = src.data, b = dst.data;
  for (let i = 0; i < a.length; i += 4) {
    b[i] = lut[a[i]]; b[i + 1] = lut[a[i + 1]]; b[i + 2] = lut[a[i + 2]]; b[i + 3] = 255;
  }
}

// ---------------------------------------------------------------- modes
function setMode(mode) {
  app.mode = mode;
  const play = mode === 'play';
  $('btn-mode').textContent = play ? '✎ Build' : '▶ Play';
  $('btn-mode').classList.toggle('stop', play);
  $('btn-restart').hidden = !play;
  $('mode-pill').textContent = play ? 'PLAYING' : 'BUILD';
  $('mode-pill').classList.toggle('running', play);
  $('hint-inline').textContent = play ? app.gameDef.playHint : app.gameDef.buildHint;
  $('win').hidden = true;
  $('play').classList.toggle('playing', play);
  input.clear();
  resizeGame();
  app.effects.clear();
  if (play) { setFixing(false); setCleaning(false); setChallengeMenu(false); }
  $('btn-challenge').hidden = play || !gameChallenges().length;
  if (play) {
    app.sfx.ensure();
    scan(true);                       // one last look, then freeze the level
    app.session = app.gameDef.create({
      det: app.det, start: { ...app.start }, settings: settingsFor(app.gameDef), W: WORLD_W, H: WORLD_H,
    });
    const warning = app.gameDef.checkLevel?.(app.det);
    if (warning) toast(warning, 3000);
    else if (touchOn() && !app.portraitTipShown && innerHeight > innerWidth && innerWidth < 700) {
      app.portraitTipShown = true;
      toast('Tip: turn sideways for a bigger view', 3000);
    }
  } else {
    app.session = null;
  }
  $('btn-zoom').hidden = !(play && app.session?.focus);
  updateFreezeButtons();
  resizeGame();   // the zoomed view needs the session
}

function restart() {
  if (!app.session) return;
  $('win').hidden = true;
  app.effects.clear();
  app.session.restart();
  updateCamera(true);
}

const blurAfter = (fn) => (e) => { e.currentTarget.blur(); fn(); };
$('btn-mode').addEventListener('click', blurAfter(() => setMode(app.mode === 'play' ? 'build' : 'play')));
$('btn-restart').addEventListener('click', blurAfter(restart));
$('btn-zoom').addEventListener('click', blurAfter(toggleZoom));
$('btn-again').addEventListener('click', blurAfter(restart));
$('btn-tobuild').addEventListener('click', blurAfter(() => setMode('build')));
$('btn-view').addEventListener('click', blurAfter(toggleView));
$('btn-sound').addEventListener('click', blurAfter(toggleSound));
$('btn-recal').addEventListener('click', blurAfter(() => {
  setMode('build');
  if (app.currentLevelId) { show('library'); return; }
  show('setup');
  if (app.source?.kind === 'webcam') loadSavedCorners();
}));
$('btn-full').addEventListener('click', blurAfter(toggleFullscreen));

function toggleView() {
  app.view = app.view === 'camera' ? 'clean' : 'camera';
  $('btn-view').textContent = 'View: ' + (app.view === 'camera' ? 'Camera' : 'Clean');
}
function toggleSound() {
  app.sfx.muted = !app.sfx.muted;
  $('sound-icon').textContent = app.sfx.muted ? '🔇' : '🔊';
  $('btn-sound').setAttribute('aria-pressed', String(!app.sfx.muted));
}
if (!document.fullscreenEnabled) $('btn-full').hidden = true;
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (smallTouch()) holdLandscape();
  else document.documentElement.requestFullscreen?.();
}

$('sens').addEventListener('input', (e) => { app.vision.sensitivity = +e.target.value; scan(true); });
$('match').value = String(app.vision.colourMatch);
$('match').addEventListener('input', (e) => { app.vision.colourMatch = +e.target.value; saveSettings(); scan(true); });
$('gap').addEventListener('input', (e) => { app.vision.gapFill = +e.target.value; scan(true); });

// ---------------------------------------------------------------- fix colours
// Click anything the camera got wrong and say what it should be. The colours
// under the click become new examples for that type (or "ignore").
const fixLabel = (c) => (c === 'ignore' ? 'ignored'
  : app.gameDef.colours[c] ? `${COLOUR_INFO[c].name.toLowerCase()} (${app.gameDef.colours[c].toLowerCase()})` : COLOUR_INFO[c].name.toLowerCase());
const MAX_SAMPLES = 150;

function setFixing(on) {
  app.fixing = on;
  if (on && app.cleaning) setCleaning(false);
  if (on) setChallengeMenu(false);
  if (on && app.mode === 'play') setMode('build');
  $('btn-fix').setAttribute('aria-pressed', String(on));
  $('fix-panel').hidden = !on;
  gameCanvas.classList.toggle('fixing', on);
  if (!on) hideFixMenu();
  updateFixPanel();
}
function updateFixPanel() {
  const n = app.fixUndo.length, total = app.vision.samples.length;
  $('fix-count').textContent = total
    ? `${total} colour example${total === 1 ? '' : 's'} saved on this computer${n ? ` (${n} fix${n === 1 ? '' : 'es'} this session)` : ''}.`
    : 'No fixes yet. Using the standard marker colours.';
  $('btn-fix-undo').disabled = !n;
  $('btn-fix-reset').disabled = !total;
}
function hideFixMenu() {
  $('fix-menu').hidden = true;
  app.pendingFix = null;
}
function openFixMenu(x, y, clientX, clientY) {
  const samples = sampleColours(app.det, x, y, 12);
  if (!samples) {
    toast('That looks like blank paper. Click right on the marker line.', 3000);
    return;
  }
  const current = colourAt(app.det, x, y, 12);
  app.pendingFix = { samples };
  $('fix-menu-title').textContent = current
    ? `The camera sees this as ${fixLabel(current)}. It should be…`
    : 'The camera is ignoring this. It should be…';
  document.querySelectorAll('#fix-menu [data-type]').forEach((b) =>
    b.classList.toggle('current', b.dataset.type === (current || 'ignore')));
  const menu = $('fix-menu');
  menu.hidden = false;
  const st = $('stage').getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = `${Math.min(st.width - mw - 8, Math.max(8, clientX - st.left + 12))}px`;
  menu.style.top = `${Math.min(st.height - mh - 8, Math.max(8, clientY - st.top - 20))}px`;
  menu.querySelector(`[data-type="${current === 'black' ? 'blue' : 'black'}"]`)?.focus();
}
function applyFix(type) {
  const fix = app.pendingFix;
  hideFixMenu();
  if (!fix || type === 'cancel') return;
  app.vision.samples.push(...fix.samples.map((c) => ({ ...c, type })));
  app.fixUndo.push(fix.samples.length);
  // Keep the newest examples if the list grows very long.
  if (app.vision.samples.length > MAX_SAMPLES) app.vision.samples.splice(0, app.vision.samples.length - MAX_SAMPLES);
  saveSettings();
  scan(true);
  updateFixPanel();
  toast(type === 'ignore' ? 'Got it: that colour will be ignored.' : `Got it: that colour is now ${fixLabel(type)}.`);
}
document.querySelectorAll('#fix-menu > [data-type]').forEach((b) =>
  b.addEventListener('click', () => applyFix(b.dataset.type)));
$('btn-fix').addEventListener('click', blurAfter(() => setFixing(!app.fixing)));
$('btn-fix-done').addEventListener('click', () => setFixing(false));
$('btn-fix-undo').addEventListener('click', () => {
  const n = app.fixUndo.pop();
  if (!n) return;
  app.vision.samples.splice(app.vision.samples.length - n, n);
  saveSettings();
  scan(true);
  updateFixPanel();
  toast('Undone');
});
$('btn-fix-reset').addEventListener('click', () => {
  if (!confirm('Forget all colour fixes on this computer and go back to the standard marker colours?')) return;
  app.vision.samples = [];
  app.fixUndo = [];
  saveSettings();
  scan(true);
  updateFixPanel();
  toast('Back to the standard marker colours');
});

// ---------------------------------------------------------------- challenges
// A brief for the class to design a level for (from the game's own list). While
// building, a card shows the brief and ticks off what the level needs as the
// drawing changes. While playing, it shows the three stars to earn; the end
// card says which were earned. Saved levels remember their challenge.
function gameChallenges() { return app.gameDef?.challenges || []; }
function currentChallenge() { return gameChallenges().find((c) => c.id === app.challengeId) || null; }
app.ccHidden = false;

function setChallenge(id) {
  app.challengeId = id || '';
  saveSettings();
  renderChallengeMenu();
  updateChallengeCard(true);
}
function renderChallengeMenu() {
  const list = $('challenge-list');
  list.innerHTML = '';
  const items = [{ id: '', icon: '✏️', title: 'Free build', brief: 'No brief: draw any level you like.' }, ...gameChallenges()];
  for (const ch of items) {
    const b = document.createElement('button');
    b.className = 'secondary';
    b.setAttribute('aria-pressed', String(ch.id === app.challengeId));
    b.innerHTML = '<span class="ci"></span><b></b><small></small>';
    b.querySelector('.ci').textContent = ch.icon;
    b.querySelector('b').textContent = ch.title;
    b.querySelector('small').textContent = ch.brief;
    b.addEventListener('click', () => setChallenge(ch.id));
    list.append(b);
  }
  const ch = currentChallenge();
  $('btn-challenge-lbl').textContent = ch ? ` ${ch.title}` : ' Challenge';
  $('btn-challenge').setAttribute('aria-pressed', String(!!ch));
  $('challenge-print').href = 'template.html' + (ch ? `?challenge=${encodeURIComponent(ch.id)}` : '');
  $('challenge-print').textContent = ch ? '🖨 Print sheets for this challenge' : '🖨 Print sheets';
  $('btn-challenge').hidden = app.mode === 'play' || !gameChallenges().length;
}
function setChallengeMenu(on) {
  $('challenge-menu').hidden = !on;
  if (on) {
    if (app.fixing) setFixing(false);
    if (app.cleaning) setCleaning(false);
    renderChallengeMenu();
  }
}
$('btn-challenge').addEventListener('click', blurAfter(() => setChallengeMenu($('challenge-menu').hidden)));
$('btn-challenge-done').addEventListener('click', () => setChallengeMenu(false));
$('cc-hide').addEventListener('click', () => { app.ccHidden = true; updateChallengeCard(true); });
$('cc-show').addEventListener('click', () => { app.ccHidden = false; updateChallengeCard(true); });

// What the level needs, checked against the current drawing.
function challengeDesign(ch) {
  const facts = app.det && app.gameDef.levelFacts ? app.gameDef.levelFacts(app.det, app.start, WORLD_W, WORLD_H) : null;
  return ch.design.map((d) => ({ label: d.label, ok: !!(facts && d.check(facts)) }));
}
let ccSig = '';
function updateChallengeCard(force = false) {
  const ch = currentChallenge();
  const card = $('challenge-card');
  if (!ch || !isActive('play')) {
    card.hidden = true;
    $('cc-show').hidden = true;
    ccSig = '';
    return;
  }
  const playing = app.mode === 'play';
  const design = challengeDesign(ch);
  const sig = [ch.id, playing, app.ccHidden, design.map((d) => (d.ok ? 1 : 0)).join('')].join('|');
  if (sig === ccSig && !force) return;
  ccSig = sig;
  card.hidden = app.ccHidden && !playing;
  $('cc-show').hidden = !(app.ccHidden && !playing);
  card.classList.toggle('playing', playing);
  $('cc-title').textContent = `${ch.icon} ${ch.title}`;
  $('cc-brief').textContent = ch.brief;
  const fill = (ul, rows) => {
    ul.innerHTML = '';
    for (const r of rows) {
      const li = document.createElement('li');
      li.textContent = r.label;
      if (r.ok) li.classList.add('ok');
      ul.append(li);
    }
  };
  fill($('cc-design'), design);
  fill($('cc-play'), ch.play.map((p) => ({ label: p.label })));
}
// The stars from a finished run.
function challengeResult() {
  const ch = currentChallenge();
  const ses = app.session;
  if (!ch || !ses?.runStats) return null;
  const run = ses.runStats();
  const checks = ch.play.map((p) => ({ label: p.label, ok: !!p.check(run) }));
  return { ch, checks, stars: checks.filter((c) => c.ok).length };
}

// ---------------------------------------------------------------- clean up
// The clean board is the key: a picture of the board with nothing drawn on it
// (old smudges and stains are fine). Marks that look the same as in that
// picture are ignored, so only new drawing counts.
//   Board is clean now  takes the whole picture.
//   Wipe brush          updates it just where you paint: whatever is there now
//                       becomes "clean board", but anything drawn there later
//                       still counts.
//   Specks              marks smaller than a set size are ignored.
// It belongs to this camera view: it's dropped when the corners or the
// picture source change. In projector mode it's remembered in the browser with
// the line-up, and can be saved as a file. Saving a level paints the ignored
// marks out of the saved picture.
app.cleanup = { source: null, key: '', strokes: [], slate: null, slateCount: 0, refCache: null, brush: 22 };
app.cleaning = false;

function cleanupKey() { return JSON.stringify(app.corners.map((c) => [Math.round(c.x), Math.round(c.y)])); }
function checkCleanupOwner() {
  const cu = app.cleanup;
  if (cu.source === app.source && cu.key === cleanupKey()) return;
  const had = cu.strokes.length || cu.slate;
  Object.assign(cu, { source: app.source, key: cleanupKey(), strokes: [], slate: null, slateCount: 0, refCache: null });
  if (had) updateCleanPanel();
}
// slate: { img: ImageData (level size, before brightness/contrast),
//          has: Uint8Array at the detector's size, or null for the whole picture,
//          version }
function setSlate(img, has = null) {
  app.cleanup.slate = { img, has, version: (app.cleanup.slate?.version || 0) + 1 };
  app.cleanup.refCache = null;
}
function clearSlate() {
  app.cleanup.slate = null;
  app.cleanup.slateCount = 0;
  app.cleanup.strokes = [];
  app.cleanup.refCache = null;
}
// The clean-board picture, as the detector compares it (same brightness and
// contrast as the live picture, so changing those doesn't bring stains back).
function currentRef() {
  const cu = app.cleanup, sl = cu.slate;
  if (!sl) return null;
  const adj = app.source?.kind === 'webcam' ? app.adjust : { bright: 0, contrast: 1 };
  const key = `${sl.version}|${adj.bright}|${adj.contrast}|${app.vision.scale}`;
  if (cu.refCache?.key !== key) {
    const im = new ImageData(WORLD_W, WORLD_H);
    adjustImage(sl.img, im, adj);
    const d = detectLevel(im, { ...app.vision, ref: null });
    cu.refCache = { key, ref: { w: d.w, h: d.h, norm: d.norm, has: sl.has }, counts: d.counts };
  }
  return cu.refCache.ref;
}
const copyImage = (im) => new ImageData(new Uint8ClampedArray(im.data), im.width, im.height);

function setCleaning(on) {
  app.cleaning = on;
  if (on) {
    if (app.mode === 'play') setMode('build');
    if (app.fixing) setFixing(false);
    setChallengeMenu(false);
  }
  $('btn-clean').setAttribute('aria-pressed', String(on));
  $('clean-panel').hidden = !on;
  gameCanvas.classList.toggle('erasing', on);
  app.eraseStroke = null;
  updateCleanPanel();
}
function slateStatus() {
  const cu = app.cleanup;
  if (app.source?.kind !== 'webcam') return 'Only for a live camera. For a saved level, use the wipe brush.';
  if (cu.slate && !cu.slate.has) {
    return cu.slateCount
      ? `Ignoring ${cu.slateCount} old mark${cu.slateCount === 1 ? '' : 's'} that were on the board. Press again whenever the board is clean.`
      : 'Clean board ✓ Only new drawing counts. Press again whenever the board has been wiped.';
  }
  return 'Press while the board has no drawing on it (old smudges are fine). After that, only new drawing counts.';
}
function updateCleanPanel() {
  const cu = app.cleanup;
  const live = app.source?.kind === 'webcam';
  for (const id of ['btn-clean-snap', 'btn-board-snap']) $(id).disabled = !live || !app.H;
  for (const id of ['btn-clean-unsnap', 'btn-board-unsnap']) $(id).hidden = !cu.slate;
  for (const id of ['clean-snap-status', 'board-status']) $(id).textContent = slateStatus();
  $('btn-board-download').disabled = !(cu.slate && !cu.slate.has);
  $('btn-erase-undo').disabled = !cu.strokes.length;
  $('btn-erase-clear').disabled = !cu.strokes.length;
  $('min-area').value = String(app.vision.minArea);
  document.querySelectorAll('.adj-bright').forEach((el) => { el.value = String(app.adjust.bright); el.disabled = !live; });
  document.querySelectorAll('.adj-contrast').forEach((el) => { el.value = String(app.adjust.contrast); el.disabled = !live; });
  document.querySelectorAll('#clean-panel [data-brush]').forEach((b) =>
    b.setAttribute('aria-pressed', String(+b.dataset.brush === cu.brush)));
  if (app.projMode) renderWizard();
}

// Brush strokes as a mask: at the detector's size, or at level size (s = 1).
function strokeMask(strokes, s = app.vision.scale) {
  const w = Math.floor(WORLD_W / s), h = Math.floor(WORLD_H / s);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.scale(1 / s, 1 / s);
  traceStrokes(ctx, strokes, '#fff');
  const d = ctx.getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = d[i * 4 + 3] > 40 ? 1 : 0;
  return mask;
}
function traceStrokes(ctx, strokes, colour) {
  ctx.strokeStyle = ctx.fillStyle = colour;
  ctx.lineCap = ctx.lineJoin = 'round';
  for (const st of strokes) {
    ctx.lineWidth = st.r * 2;
    ctx.beginPath();
    ctx.arc(st.pts[0].x, st.pts[0].y, st.r, 0, Math.PI * 2);
    ctx.fill();
    if (st.pts.length > 1) {
      ctx.beginPath();
      ctx.moveTo(st.pts[0].x, st.pts[0].y);
      for (const p of st.pts) ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
  }
}
// The wipe stroke being drawn.
function drawErased(ctx) {
  const cur = app.eraseStroke;
  if (!cur) return;
  ctx.save();
  ctx.globalAlpha = 0.45;
  traceStrokes(ctx, [cur], '#7fd1a8');
  ctx.restore();
}

// Wipe: copy the board as it is now, under the stroke, into the clean-board
// picture. Keeps what it replaced, for Undo.
function applyWipe(st) {
  const cu = app.cleanup;
  scan(true);                         // the latest look at the board
  const s = app.vision.scale;
  const dw = Math.floor(WORLD_W / s), dh = Math.floor(WORLD_H / s);
  if (!cu.slate) setSlate(copyImage(app.rawImg), new Uint8Array(dw * dh));
  const sl = cu.slate;
  const big = strokeMask([st], 1), small = strokeMask([st]);
  const px = [];
  for (let i = 0; i < big.length; i++) if (big[i]) px.push(i);
  const oldPx = new Uint8ClampedArray(px.length * 4);
  px.forEach((i, k) => {
    for (let c = 0; c < 4; c++) { oldPx[k * 4 + c] = sl.img.data[i * 4 + c]; sl.img.data[i * 4 + c] = app.rawImg.data[i * 4 + c]; }
  });
  let oldHas = null;
  if (sl.has) {
    oldHas = sl.has.slice();
    for (let i = 0; i < small.length; i++) if (small[i]) sl.has[i] = 1;
  }
  st.undo = { slate: sl, px, oldPx, oldHas };
  sl.version++;
  cu.refCache = null;
}
function undoWipe(st) {
  const u = st.undo, cu = app.cleanup;
  if (!u || u.slate !== cu.slate) return;   // the whole picture was replaced since
  u.px.forEach((i, k) => { for (let c = 0; c < 4; c++) u.slate.img.data[i * 4 + c] = u.oldPx[k * 4 + c]; });
  if (u.oldHas) u.slate.has = u.oldHas;
  u.slate.version++;
  cu.refCache = null;
  if (u.slate.has && u.slate.has.indexOf(1) < 0) clearSlate();
}

function worldPoint(e) {
  const r = gameCanvas.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * WORLD_W, y: ((e.clientY - r.top) / r.height) * WORLD_H };
}
function startErase(e) {
  e.preventDefault();
  try { gameCanvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  app.eraseStroke = { r: app.cleanup.brush, pts: [worldPoint(e)], id: e.pointerId };
}
$('game-canvas').addEventListener('pointermove', (e) => {
  const st = app.eraseStroke;
  if (!st || e.pointerId !== st.id) return;
  const p = worldPoint(e), q = st.pts[st.pts.length - 1];
  if (Math.hypot(p.x - q.x, p.y - q.y) >= 3) st.pts.push(p);
});
const endErase = (e) => {
  const cur = app.eraseStroke;
  if (!cur || e.pointerId !== cur.id) return;
  app.eraseStroke = null;
  checkCleanupOwner();
  const st = { r: cur.r, pts: cur.pts };
  applyWipe(st);
  app.cleanup.strokes.push(st);
  scan(true);
  updateCleanPanel();
  if (app.cleanup.slate && !app.cleanup.slate.has) rememberProjector();
};
$('game-canvas').addEventListener('pointerup', endErase);
$('game-canvas').addEventListener('pointercancel', endErase);

$('btn-clean').addEventListener('click', blurAfter(() => setCleaning(!app.cleaning)));
$('btn-clean-done').addEventListener('click', () => setCleaning(false));
document.querySelectorAll('#clean-panel [data-brush]').forEach((b) => b.addEventListener('click', () => {
  app.cleanup.brush = +b.dataset.brush;
  updateCleanPanel();
}));
$('btn-erase-undo').addEventListener('click', () => {
  const st = app.cleanup.strokes.pop();
  if (st) undoWipe(st);
  scan(true);
  updateCleanPanel();
});
$('btn-erase-clear').addEventListener('click', () => {
  const cu = app.cleanup;
  while (cu.strokes.length) undoWipe(cu.strokes.pop());
  scan(true);
  updateCleanPanel();
  toast('Wipes undone');
});

// Board is clean now: the whole picture.
function snapCleanBoard() {
  if (app.source?.kind !== 'webcam' || !app.H) return;
  checkCleanupOwner();
  clearSlate();
  scan(true);                       // a fresh look, nothing ignored
  const cu = app.cleanup;
  cu.slateCount = usedColours().reduce((n, c) => n + app.det.counts[c], 0);
  setSlate(copyImage(app.rawImg));
  scan(true);
  updateCleanPanel();
  rememberProjector();
  toast(cu.slateCount ? `Got it: ${cu.slateCount} old mark${cu.slateCount === 1 ? '' : 's'} will be ignored.` : 'Got it: only new drawing will count.');
}
function stopIgnoring() {
  clearSlate();
  scan(true);
  updateCleanPanel();
  rememberProjector();
}
$('btn-clean-snap').addEventListener('click', snapCleanBoard);
$('btn-board-snap').addEventListener('click', snapCleanBoard);
$('btn-clean-unsnap').addEventListener('click', stopIgnoring);
$('btn-board-unsnap').addEventListener('click', stopIgnoring);
$('min-area').addEventListener('input', (e) => { app.vision.minArea = +e.target.value; saveSettings(); scan(true); });
// Brightness and contrast (there's a pair in the Clean up panel and in projector setup).
document.querySelectorAll('.adj-bright, .adj-contrast').forEach((el) => el.addEventListener('input', () => {
  if (el.classList.contains('adj-bright')) app.adjust.bright = +el.value;
  else app.adjust.contrast = +el.value;
  updateCleanPanel();
  saveSettings();
  if (app.H) scan(true);
}));
document.querySelectorAll('.adj-reset').forEach((el) => el.addEventListener('click', () => {
  app.adjust = { bright: 0, contrast: 1 };
  updateCleanPanel();
  saveSettings();
  if (app.H) scan(true);
}));

// The picture to save: with erased and ignored marks painted out, so the
// saved level replays clean.
function cleanedPaper() {
  const det = app.det;
  if (!det?.skipped || det.skipped.indexOf(1) < 0) return app.paperCanvas;
  const c = document.createElement('canvas');
  c.width = app.paperCanvas.width;
  c.height = app.paperCanvas.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(app.paperCanvas, 0, 0);
  const s = det.scale;
  ctx.fillStyle = `rgb(${det.paper.map((v) => Math.round(v)).join(',')})`;
  for (let y = 0; y < det.h; y++) for (let x = 0; x < det.w; x++) {
    if (det.skipped[y * det.w + x]) ctx.fillRect(x * s - s / 2, y * s - s / 2, s * 2, s * 2);
  }
  return c;
}

// ---------------------------------------------------------------- class levels

function fmtDate(t) {
  try { return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; }
}

async function renderLibrary() {
  const grid = $('lib-grid');
  let levels = [];
  try { levels = await Library.listLevels(app.gameDef.id); } catch (err) {
    grid.innerHTML = '';
    $('lib-empty').hidden = false;
    $('lib-empty').innerHTML = `<p><b>This browser won't let the game save levels.</b></p><p>${err.message || ''} Private/incognito windows often block saving.</p>`;
    return;
  }
  app.levelIds = levels.map((l) => l.id);
  $('lib-empty').hidden = levels.length > 0;
  $('btn-export').disabled = !levels.length;
  grid.innerHTML = '';
  for (const l of levels) {
    const li = document.createElement('li');
    li.className = 'lib-card';
    li.innerHTML = `
      <button class="thumb" aria-label="Play ${escapeHtml(l.name)}"><img alt="" src="${l.thumb}"></button>
      <div class="meta"><div class="name"></div><div class="date">${fmtDate(l.created)}</div></div>
      <div class="acts">
        <button class="primary play">▶ Play</button>
        <button class="secondary ren" title="Rename">✎</button>
        <button class="secondary del" title="Delete">🗑</button>
      </div>`;
    li.querySelector('.name').textContent = l.name;
    li.querySelector('.thumb').addEventListener('click', () => playLevel(l.id));
    li.querySelector('.play').addEventListener('click', () => playLevel(l.id));
    li.querySelector('.ren').addEventListener('click', async () => {
      const name = prompt('New name for this level:', l.name);
      if (name && name.trim()) { await Library.renameLevel(l.id, name.trim().slice(0, 80)); renderLibrary(); }
    });
    li.querySelector('.del').addEventListener('click', async () => {
      if (!confirm(`Delete "${l.name}"? This can't be undone (unless it's in an exported library file).`)) return;
      await Library.deleteLevel(l.id);
      renderLibrary();
    });
    grid.appendChild(li);
  }
}
const escapeHtml = (t) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function playLevel(id) {
  const level = await Library.getLevel(id);
  if (!level) return;
  if (level.game && level.game !== app.gameDef.id && GAMES.some((g) => g.id === level.game)) chooseGame(level.game);
  if (!app.levelIds.includes(id)) app.levelIds = (await Library.listLevels(app.gameDef.id)).map((l) => l.id);
  const img = await Library.loadImage(level.image);
  stopSource();
  app.source = new ImageSource(img);
  setCorners([{ x: 0, y: 0 }, { x: img.width, y: 0 }, { x: img.width, y: img.height }, { x: 0, y: img.height }]);
  const paper = [{ x: 0, y: 0 }, { x: WORLD_W, y: 0 }, { x: WORLD_W, y: WORLD_H }, { x: 0, y: WORLD_H }];
  app.H = computeHomography(paper, app.corners);
  app.start = level.start || { ...app.gameDef.defaultStart };
  if (typeof level.challenge === 'string') { app.challengeId = level.challenge; renderChallengeMenu(); }
  app.currentLevelId = id;
  app.currentLevelName = level.name;
  updateLevelNav();
  show('play');
  setMode('build');
  scan(true);
  if (!level.start) {
    app.start = app.gameDef.guessStart(app.det);
    Library.updateStart(id, app.start).catch(() => {});
  }
  toast(level.name, 1800);
}

function stepLevel(dir) {
  const ids = app.levelIds;
  if (!ids.length || !app.currentLevelId) return;
  const i = ids.indexOf(app.currentLevelId);
  playLevel(ids[(i + dir + ids.length) % ids.length]);
}

function updateLevelNav() {
  const on = !!app.currentLevelId;
  $('level-nav').hidden = !on;
  $('btn-recal').textContent = on ? '📚 All levels' : '⚙ Setup';
  $('btn-levels').hidden = on;
  if (on) {
    const i = app.levelIds.indexOf(app.currentLevelId);
    $('level-name').textContent = `${app.currentLevelName || ''}  (${i + 1}/${app.levelIds.length})`;
    $('level-name').title = app.currentLevelName || '';
    $('btn-prev-level').disabled = $('btn-next-level').disabled = app.levelIds.length < 2;
  }
}

$('btn-library').addEventListener('click', () => { stopSource(); show('library'); });
$('btn-levels').addEventListener('click', blurAfter(() => { setMode('build'); stopSource(); app.currentLevelId = null; show('library'); }));
$('btn-prev-level').addEventListener('click', blurAfter(() => stepLevel(-1)));
$('btn-next-level').addEventListener('click', blurAfter(() => stepLevel(1)));
for (const id of ['scan-input', 'lib-file-input']) {
  document.querySelector(`label[for="${id}"]`).addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $(id).click(); }
  });
}

// --- Save level
$('btn-save').addEventListener('click', blurAfter(async () => {
  if (!app.source) return;
  if (app.mode === 'build') scan(true);
  const count = (await Library.listLevels(app.gameDef.id).catch(() => [])).length;
  $('save-name').value = app.currentLevelId ? (app.currentLevelName || '') : `Level ${count + 1}`;
  $('save-as-new').hidden = !app.currentLevelId;
  $('save-ok').textContent = app.currentLevelId ? 'Update' : 'Save';
  $('save-dialog').showModal();
  $('save-name').select();
}));
$('save-dialog').addEventListener('close', async () => {
  const how = $('save-dialog').returnValue;
  if (how !== 'save' && how !== 'new') return;
  const name = $('save-name').value.trim().slice(0, 80) || 'Untitled level';
  try {
    const level = await Library.saveLevel({
      id: how === 'save' ? app.currentLevelId : null,
      name, canvas: cleanedPaper(), start: app.start, game: app.gameDef.id, challenge: app.challengeId,
    });
    if (app.currentLevelId) { app.currentLevelId = level.id; app.currentLevelName = level.name; }
    app.levelIds = (await Library.listLevels(app.gameDef.id)).map((l) => l.id);
    if (app.currentLevelId) updateLevelNav();
    toast(`Saved "${name}" to Class levels`);
  } catch (err) {
    toast('Could not save: ' + (err.message || 'storage blocked'), 4000);
  }
});

// --- Export / import library file
$('btn-export').addEventListener('click', async () => {
  const blob = await Library.exportLibrary();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `class-levels-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('lib-file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const { added, skipped } = await Library.importLibrary(file);
    toast(`Added ${added} level${added === 1 ? '' : 's'}${skipped ? ` (${skipped} already here)` : ''}`, 3000);
  } catch (err) {
    toast(err.message, 3500);
  }
  renderLibrary();
});

// --- Add scans (PDF or photos) with a review step
let importItems = [];
function drawThumb(item) {
  const c = item.el.querySelector('canvas');
  c.width = 300; c.height = 212;
  c.getContext('2d').drawImage(item.world, 0, 0, c.width, c.height);
}
function addImportItem(item) {
  const li = document.createElement('li');
  li.className = 'import-item';
  li.innerHTML = `
    <canvas></canvas>
    <input type="text" maxlength="80" aria-label="Level name">
    <span class="badge"></span>
    <div class="row">
      <button class="secondary rot" title="Turn the page">⟳ Turn</button>
      <label class="inc"><input type="checkbox" checked> Add</label>
    </div>`;
  item.el = li;
  li.querySelector('input[type="text"]').value = item.name;
  li.querySelector('input[type="text"]').addEventListener('input', (e) => { item.name = e.target.value; });
  li.querySelector('input[type="text"]').addEventListener('focus', (e) => e.target.select());
  const badge = li.querySelector('.badge');
  badge.textContent = item.marks ? 'Corner marks found ✓' : 'No corner marks: whole page used';
  badge.classList.toggle('warn', !item.marks);
  li.querySelector('.rot').addEventListener('click', () => {
    if (item.marks) item.world = rotateCanvas(item.world, 180);
    else { item.rot = (item.rot + 90) % 360; item.world = flattenPlain(rotateCanvas(item.source, item.rot)).canvas; }
    drawThumb(item);
  });
  li.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
    item.include = e.target.checked;
    li.classList.toggle('skip', !item.include);
    updateImportButton();
  });
  $('import-list').appendChild(li);
  drawThumb(item);
}
function updateImportButton() {
  const n = importItems.filter((i) => i.include).length;
  $('import-ok').disabled = !n;
  $('import-ok').textContent = `Add ${n} level${n === 1 ? '' : 's'}`;
}

$('scan-input').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  importItems = [];
  $('import-list').innerHTML = '';
  $('import-ok').disabled = true;
  $('import-status').textContent = 'Reading files…';
  $('import-dialog').showModal();
  const startCount = (await Library.listLevels(app.gameDef.id).catch(() => [])).length;
  try {
    await readFiles(files, async (canvas, label) => {
      const res = flattenPage(canvas);
      const item = {
        name: `Level ${startCount + importItems.length + 1}`,
        label, world: res.canvas, marks: res.marks, include: true,
        rot: canvas.height > canvas.width ? 90 : 0,
        source: res.marks ? null : shrink(canvas),
      };
      importItems.push(item);
      addImportItem(item);
      updateImportButton();
      await new Promise((r) => setTimeout(r, 0));   // keep the page responsive
    }, (msg) => { $('import-status').textContent = msg; });
    const found = importItems.filter((i) => i.marks).length;
    $('import-status').textContent = importItems.length
      ? `${importItems.length} page${importItems.length === 1 ? '' : 's'} read. ${found} cropped using the corner marks. Name each level (e.g. the student's name), turn any that are sideways, then add them.`
      : 'No pages found in those files.';
  } catch (err) {
    $('import-status').textContent = 'Could not read that file: ' + (err.message || err);
  }
});
$('import-cancel').addEventListener('click', () => { importItems = []; $('import-dialog').close(); });
$('import-ok').addEventListener('click', async () => {
  const items = importItems.filter((i) => i.include);
  $('import-ok').disabled = true;
  let n = 0;
  for (const it of items) {
    $('import-status').textContent = `Saving ${++n} of ${items.length}…`;
    await Library.saveLevel({ name: it.name.trim() || 'Untitled level', canvas: it.world, start: null, game: app.gameDef.id });
  }
  importItems = [];
  $('import-dialog').close();
  toast(`Added ${items.length} level${items.length === 1 ? '' : 's'} to Class levels`, 3000);
  renderLibrary();
});

// ---------------------------------------------------------------- input
function onKeyDown(e) {
  if (!isActive('play')) return;
  // Typing in a box (level names, etc.) must never control the game.
  const t = e.target;
  if (t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox')) return;
  if (document.querySelector('dialog[open]')) return;
  if (GAME_KEYS.includes(e.code)) e.preventDefault();
  input.keyDown(e.code);
  if (e.repeat) return;
  if (e.code === 'Enter') { e.preventDefault(); setMode(app.mode === 'play' ? 'build' : 'play'); }
  else if (e.code === 'Escape' && !$('fix-menu').hidden) hideFixMenu();
  else if (e.code === 'Escape' && app.fixing) setFixing(false);
  else if (e.code === 'Escape' && app.mode === 'play') setMode('build');
  else if (e.code === 'KeyR') restart();
  else if (e.code === 'KeyF' && e.view === window) toggleFullscreen();   // the projector window does its own
  else if (e.code === 'KeyC') toggleView();
  else if (e.code === 'KeyM') toggleSound();
  else if (e.code === 'KeyV' && app.mode === 'play' && !app.projMode) toggleZoom();
  else if (e.code === 'PageDown' && app.currentLevelId) { e.preventDefault(); stepLevel(1); }
  else if (e.code === 'PageUp' && app.currentLevelId) { e.preventDefault(); stepLevel(-1); }
}
document.addEventListener('keydown', onKeyDown);
document.addEventListener('keyup', (e) => input.keyUp(e.code));
window.addEventListener('blur', () => input.clear());

// ---------------------------------------------------------------- touch controls
const touch = new TouchControls({
  left: $('tz-left'), right: $('tz-right'), dpad: $('dpad'), thumb: $('dpad-thumb'), a: $('tb-a'), b: $('tb-b'),
});
const input = new Input(touch);
const padState = {};
const coarse = window.matchMedia('(pointer: coarse)');

function touchOn() {
  if (app.touchMode === 'on') return true;
  if (app.touchMode === 'off') return false;
  return coarse.matches || app.sawTouch;
}
function updateTouch() {
  const on = touchOn();
  if ($('play').classList.contains('touch-on') !== on) {
    $('play').classList.toggle('touch-on', on);
    touch.reset();
    if (isActive('play')) resizeGame();
  }
}
// Auto mode: the first touch on the game turns the on-screen controls on.
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch' && !app.sawTouch) { app.sawTouch = true; updateTouch(); }
}, true);
coarse.addEventListener?.('change', updateTouch);
$('touch-mode').value = app.touchMode;
$('touch-mode').addEventListener('change', (e) => { app.touchMode = e.target.value; saveSettings(); updateTouch(); });
updateTouch();

// ---------------------------------------------------------------- menu (small screens)
function setMenu(open) {
  $('toolbar').classList.toggle('open', open);
  $('btn-menu').setAttribute('aria-expanded', String(open));
}
$('btn-menu').addEventListener('click', (e) => { e.stopPropagation(); setMenu(!$('toolbar').classList.contains('open')); });
// Using a tool closes the menu (except the Tune controls, which you adjust in place).
$('tools').addEventListener('click', (e) => {
  if (e.target.closest('.tune')) return;
  if (e.target.closest('button')) setMenu(false);
});
document.addEventListener('pointerdown', (e) => {
  if ($('toolbar').classList.contains('open') && !e.target.closest('#tools') && !e.target.closest('#btn-menu')) setMenu(false);
});

// ---------------------------------------------------------------- canvas
const gameCanvas = $('game-canvas');
const gameCtx = gameCanvas.getContext('2d');
let canvasScale = 1;

function resizeGame() {
  const stage = $('stage');
  const r = stage.getBoundingClientRect();
  let s = Math.min(r.width / WORLD_W, r.height / WORLD_H);
  let layout = '';
  if ($('play').classList.contains('touch-on') && app.mode === 'play') {
    // Size the controls to the screen, then fit the level beside them (landscape)
    // or above them (portrait), whichever leaves the level bigger.
    const short = Math.min(window.innerWidth, window.innerHeight);
    const dpadSize = Math.round(Math.max(120, Math.min(180, short * 0.3)));
    const btnSize = Math.round(dpadSize * 0.5);
    stage.style.setProperty('--dpad', `${dpadSize}px`);
    stage.style.setProperty('--btn', `${btnSize}px`);
    const side = dpadSize + 28;
    const sSide = Math.min((r.width - 2 * side) / WORLD_W, r.height / WORLD_H);
    const sBottom = Math.min(r.width / WORLD_W, (r.height - dpadSize - 32) / WORLD_H);
    if (sSide >= sBottom) { s = sSide; layout = 'touch-side'; } else { s = sBottom; layout = 'touch-bottom'; }
    s = Math.max(s, 0.1);
  }
  // Portrait: keep the level centred in the space above the controls.
  stage.style.paddingBottom = layout === 'touch-bottom' ? `${parseInt(stage.style.getPropertyValue('--dpad')) + 32}px` : '';
  stage.classList.toggle('touch-side', layout === 'touch-side');
  stage.classList.toggle('touch-bottom', layout === 'touch-bottom');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  let w = WORLD_W * s, h = WORLD_H * s;
  app.zoomed = zoomActive();
  if (app.zoomed) {
    // Zoomed in: the view fills the whole stage, with the controls on top.
    w = Math.floor(r.width);
    h = Math.floor(r.height - (layout === 'touch-bottom' ? parseInt(stage.style.getPropertyValue('--dpad')) + 32 : 0));
    const fit = Math.min(w / WORLD_W, h / WORLD_H);
    app.zoomScale = Math.max(fit * ZOOM, w / WORLD_W, h / WORLD_H);
  }
  app.viewW = w;
  app.viewH = h;
  app.dpr = dpr;
  gameCanvas.style.width = `${w}px`;
  gameCanvas.style.height = `${h}px`;
  gameCanvas.width = Math.round(w * dpr);
  gameCanvas.height = Math.round(h * dpr);
  canvasScale = s * dpr;
  $('btn-zoom').setAttribute('aria-pressed', String(app.zoomed));
  if (app.zoomed) updateCamera(true);
}

// ---------------------------------------------------------------- zoomed view
// While playing, the view can zoom in and follow the character (not for the
// projector, where the picture has to line up with the paper).
const ZOOM = 2.2;   // how far in, compared with seeing the whole page
function zoomActive() {
  if (app.mode !== 'play' || !app.session?.focus || app.projMode) return false;
  return app.zoom === 'on' || (app.zoom === 'auto' && touchOn());
}
function toggleZoom() {
  app.zoom = app.zoomed ? 'off' : 'on';
  saveSettings();
  resizeGame();
  toast(app.zoomed ? 'Zoomed in 🔍' : 'Whole level', 1200);
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Follow the character, looking a little ahead of where they're running.
// Small hops don't move the view up and down; bigger climbs and falls do.
function updateCamera(snap = false) {
  const f = app.session?.focus?.();
  if (!f || !app.zoomed) return;
  const cam = app.cam;
  const visW = app.viewW / app.zoomScale, visH = app.viewH / app.zoomScale;
  const leadTarget = Math.abs(f.vx) > 0.5 ? Math.sign(f.vx) * visW * 0.14 : cam.lead;
  cam.lead = snap ? 0 : cam.lead + (leadTarget - cam.lead) * 0.04;
  const tx = f.x + cam.lead;
  const ty = f.y - visH * 0.06;
  if (snap) { cam.x = tx; cam.y = ty; }
  else {
    cam.x += (tx - cam.x) * 0.16;
    const dz = visH * 0.14, dy = ty - cam.y;
    if (Math.abs(dy) > dz) cam.y += (dy - Math.sign(dy) * dz) * 0.2;
  }
  cam.x = visW >= WORLD_W ? WORLD_W / 2 : clamp(cam.x, visW / 2, WORLD_W - visW / 2);
  cam.y = visH >= WORLD_H ? WORLD_H / 2 : clamp(cam.y, visH / 2, WORLD_H - visH / 2);
}
window.addEventListener('resize', () => { if (isActive('play')) resizeGame(); });
window.addEventListener('orientationchange', () => setTimeout(() => { if (isActive('play')) resizeGame(); }, 200));
document.addEventListener('fullscreenchange', () => setTimeout(resizeGame, 50));

// Click the paper (in build mode) to move the start flag.
gameCanvas.addEventListener('pointerdown', (e) => {
  if (app.mode !== 'build') return;
  const r = gameCanvas.getBoundingClientRect();
  if (app.cleaning) { startErase(e); return; }
  if (app.fixing) {
    openFixMenu(((e.clientX - r.left) / r.width) * WORLD_W, ((e.clientY - r.top) / r.height) * WORLD_H, e.clientX, e.clientY);
    return;
  }
  if (!app.gameDef.usesStart) return;
  app.start = {
    x: Math.max(12, Math.min(WORLD_W - 12, ((e.clientX - r.left) / r.width) * WORLD_W)),
    y: Math.max(50, Math.min(WORLD_H - 4, ((e.clientY - r.top) / r.height) * WORLD_H)),
  };
  if (app.currentLevelId) Library.updateStart(app.currentLevelId, app.start).catch(() => {});
  else saveSetup();
});

// Hide the toolbar in fullscreen when the mouse is idle.
let idleTimer;
document.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  $('toolbar').classList.remove('hidden');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (document.fullscreenElement) $('toolbar').classList.add('hidden'); }, 3000);
});

let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function showEnd(kind) {
  const ses = app.session;
  if (!ses || ses.state !== kind) return;
  const card = ses.endCard();
  $('win-title').textContent = card.title;
  $('btn-again-label').textContent = card.retry;
  document.querySelector('.win-card').classList.toggle('over', !card.won);
  $('win-stats').textContent = card.stats;
  const res = challengeResult();
  $('win-challenge').hidden = !res;
  if (res) {
    $('win-stars').textContent = '★'.repeat(res.stars) + '☆'.repeat(res.checks.length - res.stars);
    $('win-stars').setAttribute('aria-label', `${res.ch.title}: ${res.stars} of ${res.checks.length} stars`);
    const ul = $('win-checks');
    ul.innerHTML = '';
    for (const c of res.checks) {
      const li = document.createElement('li');
      li.textContent = c.label;
      if (c.ok) li.classList.add('ok');
      ul.append(li);
    }
  }
  $('win').hidden = false;
}

// ---------------------------------------------------------------- drawing
function drawScene(now) {
  updateChallengeCard();
  const ctx = gameCtx;
  const zoomed = app.zoomed && app.mode === 'play' && app.session;
  if (zoomed) {
    const d = app.dpr, z = app.zoomScale;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#0d0f14';
    ctx.fillRect(0, 0, gameCanvas.width, gameCanvas.height);
    ctx.setTransform(d * z, 0, 0, d * z, d * (app.viewW / 2 - app.cam.x * z), d * (app.viewH / 2 - app.cam.y * z));
  } else {
    ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0);
  }
  ctx.imageSmoothingEnabled = true;
  // 1. The paper: the camera image, or a clean redraw of what was detected
  if (app.view === 'camera') {
    ctx.drawImage(app.paperCanvas, 0, 0, WORLD_W, WORLD_H);
  } else {
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);
    ctx.drawImage(app.cleanCanvas, 0, 0, WORLD_W, WORLD_H);
  }
  // Fix colours: tint everything the camera recognised, so mistakes stand out.
  if (app.fixing && app.view === 'camera') {
    ctx.globalAlpha = 0.6;
    ctx.drawImage(app.cleanCanvas, 0, 0, WORLD_W, WORLD_H);
    ctx.globalAlpha = 1;
  }
  // 2. The game
  if (app.mode === 'build' && app.det) {
    drawErased(ctx);
    drawOutlines(ctx, app.det, usedColours());
    app.gameDef.drawBuild(ctx, { det: app.det, start: app.start, now });
  }
  if (app.mode === 'play' && app.session) app.session.draw(ctx, { det: app.det, now, alpha: between() });
  app.effects.draw(ctx);
  if (zoomed) {
    // Status panel and mini-map stay put on the screen, at a readable size.
    const hs = app.dpr * clamp(app.viewH / 520, 0.6, 1);
    ctx.setTransform(hs, 0, 0, hs, 0, 0);
    drawHud(ctx, app.session.hud());
    drawMiniMap(ctx);
  } else if (app.mode === 'play' && app.session) drawHud(ctx, app.session.hud());
}

// A small picture of the whole level, so you can still see where the goal is.
function drawMiniMap(ctx) {
  const d = app.dpr;
  const w = Math.round(clamp(app.viewW * 0.2, 90, 170)), h = Math.round(w * WORLD_H / WORLD_W);
  const x = app.viewW - w - 10, y = 10;
  ctx.setTransform(d, 0, 0, d, 0, 0);
  ctx.save();
  ctx.globalAlpha = 0.88;
  ctx.fillStyle = '#fbfaf6';
  ctx.fillRect(x, y, w, h);
  ctx.drawImage(app.view === 'camera' ? app.paperCanvas : app.cleanCanvas, x, y, w, h);
  ctx.globalAlpha = 1;
  const k = w / WORLD_W;
  const visW = app.viewW / app.zoomScale, visH = app.viewH / app.zoomScale;
  ctx.strokeStyle = 'rgba(25,195,255,0.95)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x + (app.cam.x - visW / 2) * k, y + (app.cam.y - visH / 2) * k, Math.min(w, visW * k), Math.min(h, visH * k));
  const f = app.session.focus();
  ctx.fillStyle = '#e0157f';
  ctx.beginPath();
  ctx.arc(x + f.x * k, y + f.y * k, 3.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.5)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  ctx.restore();
}

// ---------------------------------------------------------------- projector mode
// The game is projected onto the whiteboard, on top of the drawing. The main
// screen works as usual (setup, camera view, Fix colours); a second window,
// shown by the projector, draws only the moving parts on black, so the ink on
// the board stays the level.
const projector = new Projector({ worldW: WORLD_W, worldH: WORLD_H, onState: updateProjectorUI });
projector.wallMessage = () => wizWallMessage();

function setProjMode(on) {
  app.projMode = on;
  $('step-projector').hidden = !on;
  $('step-lineup').hidden = !on;
  $('step-board').hidden = !on;
  $('step-corners').hidden = on;
  document.querySelector('.setup-panel').classList.toggle('wiz', on);
  $('wiz-progress').hidden = !on;
  if (on) Object.assign(app.wiz, { cam: false, line: false, boardSkipped: false, winAnyway: false, restored: false, open: null, current: null });
  else for (const id of ['step-camera', 'step-projector', 'step-lineup', 'step-board']) $(id).classList.remove('done', 'current', 'todo');
  $('camera-hint').textContent = on
    ? 'Point the camera at the whiteboard so it sees the whole projected picture. A slight angle is fine.'
    : 'Point the camera straight down at the paper or whiteboard. Even light, no lamp right above.';
  $('setup-canvas').setAttribute('aria-label', on
    ? 'Camera preview. The blue outline shows the part of the board the game uses.'
    : 'Camera preview. Click the four corners of the paper.');
  if (!on) { projector.close(); app.manualAlign = false; }
  updateFreezeButtons();
  updateProjectorUI();
}
function projStatus(msg, kind = '') {
  const el = $('proj-status');
  el.className = 'status ' + kind;
  el.textContent = msg;
}
let lastProjSig = '';
function updateProjectorUI() {
  if (!app.projMode) return;
  const open = projector.open;
  $('btn-proj-open').textContent = open ? '📽️ Show projector window' : '📽️ Open projector window';
  $('btn-proj-manual').disabled = !open || !app.source;
  $('btn-proj-manual').textContent = app.manualAlign ? '✖ Cancel' : '🎯 Line up';
  const saved = loadProjectorSetup();
  $('proj-restore-row').hidden = !saved;
  $('btn-proj-restore').disabled = !open || !app.source || app.manualAlign;
  updateCleanPanel();
  renderWizard();
  // Tell the teacher once each time something changes that matters.
  const sig = `${open}|${projector.fullscreen}|${projector.stale}`;
  if (sig === lastProjSig) return;
  lastProjSig = sig;
  if (!open) projStatus(projector.cal ? 'The projector window was closed. Open it again, then Line up.' : '');
  else if (projector.stale) {
    projStatus('The projector window changed size. Press Line up again.', 'warn');
    if (isActive('play')) toast('The projector window changed size. Press ⚙ Setup and Line up again.', 3500);
  }
}

// ---- Projector setup, one step at a time
// Camera -> Projector window -> Line up -> Clean board -> Start. Only the step
// you're on is open; finished ones fold up with a tick and a Change button.
app.wiz = { cam: false, line: false, boardSkipped: false, winAnyway: false, restored: false, open: null, current: null };
const WIZ_STEPS = [
  { key: 'cam', el: 'step-camera', name: 'Camera' },
  { key: 'win', el: 'step-projector', name: 'Projector window' },
  { key: 'line', el: 'step-lineup', name: 'Line up' },
  { key: 'board', el: 'step-board', name: 'Clean board' },
];
function wizardDone() {
  const w = app.wiz;
  const camOk = app.source?.kind === 'webcam' && w.cam;
  const winOk = camOk && projector.open && (projector.fullscreen || w.winAnyway);
  const lined = app.corners.length === 4 && !!app.H && !!projector.cal && !projector.stale && !app.manualAlign;
  const sl = app.cleanup.slate;
  const lineOk = winOk && lined && w.line;
  return { cam: camOk, win: winOk, line: lineOk, board: lineOk && ((sl && !sl.has) || w.boardSkipped) };
}
function renderWizard() {
  if (!app.projMode) return;
  const done = wizardDone();
  const idx = (k) => WIZ_STEPS.findIndex((st) => st.key === k);
  // The first step not done is the one you're on (or an earlier one reopened with Change).
  let ci = WIZ_STEPS.findIndex((st) => !done[st.key]);
  if (ci < 0) ci = WIZ_STEPS.length;
  if (app.wiz.open && idx(app.wiz.open) < ci) ci = idx(app.wiz.open);
  WIZ_STEPS.forEach((st, i) => {
    const el = $(st.el);
    const state = i === ci ? 'current' : i < ci ? 'done' : 'todo';
    el.classList.toggle('current', state === 'current');
    el.classList.toggle('done', state === 'done');
    el.classList.toggle('todo', state === 'todo');
    el.querySelector('.badge').textContent = state === 'current' ? 'Now' : state === 'done' ? '✓ Done' : 'Next';
    el.querySelector('.summary-text').textContent = wizSummary(st.key);
  });
  // Ticks for the projector window step.
  $('chk-win-open').classList.toggle('ok', projector.open);
  $('chk-win-full').classList.toggle('ok', projector.fullscreen);
  $('pwin-anyway-row').hidden = !projector.open || projector.fullscreen;
  $('btn-cam-ok').disabled = app.source?.kind !== 'webcam';
  $('btn-line-ok').disabled = !(app.corners.length === 4 && app.H && projector.cal && !app.manualAlign);
  $('wiz-progress').innerHTML = ci < WIZ_STEPS.length
    ? `Step ${ci + 1} of ${WIZ_STEPS.length}: <b>${WIZ_STEPS[ci].name}</b>`
    : '<b>All set ✓</b> Press Start, then draw on the board.';
  $('btn-play').textContent = done.board ? 'Start →' : done.line ? 'Start without a clean board →' : 'Start →';
  $('btn-play').disabled = !done.line;
  // Bring the step you're on into view when it changes.
  const key = WIZ_STEPS[ci]?.key || 'start';
  if (key !== app.wiz.current) {
    app.wiz.current = key;
    const el = ci < WIZ_STEPS.length ? $(WIZ_STEPS[ci].el) : $('btn-play');
    if (isActive('setup')) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 60);
  }
}
function wizSummary(key) {
  if (key === 'cam') {
    const o = app.source?.orient || {};
    const bits = [o.rotate ? `turned ${o.rotate}°` : '', o.flipH ? 'mirrored' : '', o.flipV ? 'upside down' : ''].filter(Boolean);
    const name = $('camera-select').selectedOptions[0]?.textContent || 'Camera';
    return name + (bits.length ? ` (${bits.join(', ')})` : '');
  }
  if (key === 'win') return projector.fullscreen ? 'On the projector, full screen' : 'On the projector';
  if (key === 'line') return app.wiz.restored ? 'Using last line-up' : 'Lined up';
  if (key === 'board') {
    const sl = app.cleanup.slate, n = app.cleanup.slateCount;
    if (sl && !sl.has) return n ? `Clean board taken (${n} old mark${n === 1 ? '' : 's'} ignored)` : 'Clean board taken';
    return 'Skipped';
  }
  return '';
}
// What the projector window says on the wall before lining up.
function wizWallMessage() {
  if (!app.projMode || !isActive('setup')) return null;
  const done = wizardDone();
  if (!done.cam) return ['Step 1 of 4: Camera', 'Set up the camera on the laptop first.'];
  if (!done.win) return ['Step 2 of 4: Projector window', 'Click anywhere here to fill the screen.'];
  if (!projector.cal) return ['Step 3 of 4: Line up', 'Press “Line up” on the laptop.'];
  return null;
}
$('btn-cam-ok').addEventListener('click', () => { app.wiz.cam = true; app.wiz.open = null; renderWizard(); });
$('btn-pwin-ok').addEventListener('click', () => { app.wiz.winAnyway = true; app.wiz.open = null; renderWizard(); });
$('btn-line-ok').addEventListener('click', () => { app.wiz.line = true; app.wiz.open = null; renderWizard(); });
$('btn-board-skip').addEventListener('click', () => { app.wiz.boardSkipped = true; app.wiz.open = null; renderWizard(); });
document.querySelectorAll('.link.change').forEach((b) => b.addEventListener('click', () => {
  const key = b.dataset.step;
  app.wiz.open = key;
  if (key === 'cam') app.wiz.cam = false;
  if (key === 'win') app.wiz.winAnyway = false;
  if (key === 'line') app.wiz.line = false;
  if (key === 'board') app.wiz.boardSkipped = false;
  renderWizard();
}));

$('btn-projector').addEventListener('click', async () => {
  setProjMode(true);
  show('setup');
  $('step-camera').hidden = false;
  $('camera-select').closest('.field').hidden = false;
  $('btn-lock').hidden = false;
  // A line-up from earlier still holds if nothing has moved since.
  if (!projector.cal || projector.stale || !projector.open) setCorners([]);
  await startWebcam();
  updateProjectorUI();
});

$('btn-proj-open').addEventListener('click', async () => {
  const r = await projector.openWindow();
  if (r.ok) return;
  projStatus(r.retry
    ? 'Thanks. Now press Open projector window once more.'
    : 'The browser blocked the projector window. Allow pop-ups for this site, then try again.', 'warn');
});

// Lining up by hand: the projector shows the level's frame with numbered
// corners, and the teacher clicks them in the camera picture, in order.
const MANUAL_STEPS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
function manualPrompt() {
  const n = app.corners.length;
  projStatus(`Click corner ${n + 1} (${MANUAL_STEPS[n]} of the bright frame) in the camera picture.`);
}
$('btn-proj-manual').addEventListener('click', () => {
  if (app.manualAlign) {
    app.manualAlign = false;
    projector.hideFrame();
    setCorners([]);
    projStatus('Cancelled.');
    updateProjectorUI();
    return;
  }
  if (!projector.open) return;
  if (app.source?.frozen) { app.source.unfreeze(); updateFreezeButtons(); }
  app.manualAlign = true;
  app.wiz.line = false;
  app.wiz.restored = false;
  projector.showFrame();
  setCorners([]);
  updateProjectorUI();
  manualPrompt();
});
function projectorSetupClick(e, p) {
  if (app.manualAlign) {
    const pts = [...app.corners, { x: p.x, y: p.y }];
    setCorners(pts, true);
    if (pts.length < 4) { manualPrompt(); return; }
    app.manualAlign = false;
    projector.setManual();
    useCorners();
    rememberProjector();
    lastProjSig = '';
    updateProjectorUI();
    projStatus('Lined up ✓ Drag a numbered corner to fine-tune: the lit area on the board shows where the level is.', 'ok');
    return;
  }
  // Fine-tune either kind of line-up by dragging a corner.
  if (app.corners.length !== 4) return;
  const hit = app.corners.findIndex((c) => Math.hypot(c.x - p.x, c.y - p.y) < 22 * p.scale);
  if (hit < 0) return;
  dragging = hit;
  try { setupCanvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
}

// ---- A fixed setup: remember the line-up and the clean board
// For a projector and camera that stay put, the line-up and the clean-board
// picture are kept in this browser, so next time it's "Use last line-up".
const PROJ_KEY = 'paperArcade.projector';
function loadProjectorSetup() {
  try { return JSON.parse(localStorage.getItem(PROJ_KEY) || 'null'); } catch { return null; }
}
function imageToDataURL(img, type = 'image/jpeg') {
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  c.getContext('2d').putImageData(img, 0, 0);
  return c.toDataURL(type, 0.92);
}
async function dataURLToImage(url) {
  const im = new Image();
  im.src = url;
  await im.decode();
  const c = document.createElement('canvas');
  c.width = WORLD_W; c.height = WORLD_H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(im, 0, 0, WORLD_W, WORLD_H);
  return ctx.getImageData(0, 0, WORLD_W, WORLD_H);
}
function rememberProjector() {
  if (!app.projMode || !projector.cal || app.corners.length !== 4 || app.source?.kind !== 'webcam') return;
  const sl = app.cleanup.slate;
  const data = {
    corners: app.corners.map((c) => ({ x: c.x, y: c.y })),
    win: { w: projector.cal.w, h: projector.cal.h },
    cam: { w: app.source.width, h: app.source.height },
    orient: app.source.orient,
    slate: sl && !sl.has ? imageToDataURL(sl.img) : null,
    slateCount: app.cleanup.slateCount,
    savedAt: Date.now(),
  };
  try { localStorage.setItem(PROJ_KEY, JSON.stringify(data)); }
  catch {
    // Too big for the browser's storage: keep the line-up without the picture.
    try { localStorage.setItem(PROJ_KEY, JSON.stringify({ ...data, slate: null })); } catch { /* ignore */ }
  }
}
$('btn-proj-restore').addEventListener('click', async () => {
  const saved = loadProjectorSetup();
  if (!saved || !projector.open || !app.source) return;
  const { w, h } = projector.size();
  if (Math.abs(w - saved.win.w) > 2 || Math.abs(h - saved.win.h) > 2) {
    projStatus(`The projector window is a different size from last time (${w}×${h}, was ${saved.win.w}×${saved.win.h}). Make it full screen on the projector, or Line up again.`, 'warn');
    return;
  }
  if (app.source.width !== saved.cam.w || app.source.height !== saved.cam.h) {
    projStatus('The camera picture is a different size from last time (another camera, or turned). Line up again.', 'warn');
    return;
  }
  setCorners(saved.corners, true);
  projector.setManual();
  useCorners();
  checkCleanupOwner();
  if (saved.slate) {
    setSlate(await dataURLToImage(saved.slate));
    app.cleanup.slateCount = saved.slateCount || 0;
  }
  scan(true);
  lastProjSig = '';
  updateProjectorUI();
  const when = new Date(saved.savedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  app.wiz.restored = true;
  renderWizard();
  projStatus(`Using the line-up from ${when}${saved.slate ? ', with its clean board' : ''} ✓ If the game doesn't sit on the drawing, Line up again.`, 'ok');
});

// ---- Clean board step: what the game sees, while setting up
function drawBoardPreview() {
  const cv = $('board-preview');
  if ($('step-board').hidden || !app.H) return;
  if (app.corners.length !== 4) { $('step-board').hidden = true; return; }
  scan();
  const ctx = cv.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(app.paperCanvas, 0, 0, cv.width, cv.height);
  if (app.det) {
    ctx.setTransform(cv.width / WORLD_W, 0, 0, cv.height / WORLD_H, 0, 0);
    drawOutlines(ctx, app.det, usedColours());
  }
}
$('btn-board-download').addEventListener('click', () => {
  const sl = app.cleanup.slate;
  if (!sl || sl.has) return;
  const a = document.createElement('a');
  a.href = imageToDataURL(sl.img, 'image/png');
  a.download = 'clean-board.png';
  a.click();
});
$('board-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !app.H) return;
  try {
    const im = await loadImageFile(file);
    let img;
    if (app.source?.kind === 'webcam' && im.width === app.source.width && im.height === app.source.height) {
      // A photo from this camera: straighten it the same way as the live picture.
      const c = document.createElement('canvas');
      c.width = im.width; c.height = im.height;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(im, 0, 0);
      img = new ImageData(WORLD_W, WORLD_H);
      warpImage(ctx.getImageData(0, 0, im.width, im.height), app.H, WORLD_W, WORLD_H, img);
    } else {
      const c = document.createElement('canvas');
      c.width = WORLD_W; c.height = WORLD_H;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(im, 0, 0, WORLD_W, WORLD_H);
      img = ctx.getImageData(0, 0, WORLD_W, WORLD_H);
    }
    checkCleanupOwner();
    clearSlate();
    setSlate(img);
    currentRef();
    app.cleanup.slateCount = usedColours().reduce((n, c) => n + (app.cleanup.refCache.counts[c] || 0), 0);
    scan(true);
    updateCleanPanel();
    rememberProjector();
    toast('Clean board loaded ✓');
  } catch {
    toast('Couldn’t read that picture.');
  }
});

// What the projector shows, in level coordinates.
function drawProjected(ctx, now) {
  const ses = app.mode === 'play' ? app.session : null;
  if (!ses) {
    // Building: light up the play area so everyone can see how big it is,
    // with a bright edge. The light is even, so the camera still reads the
    // drawing fine (nothing coloured is projected onto it).
    ctx.fillStyle = '#5a5a5a';
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 6;
    ctx.strokeRect(0, 0, WORLD_W, WORLD_H);
    const k = 70;
    ctx.lineWidth = 12;
    for (const [x, y, dx, dy] of [[0, 0, 1, 1], [WORLD_W, 0, -1, 1], [WORLD_W, WORLD_H, -1, -1], [0, WORLD_H, 1, -1]]) {
      ctx.beginPath();
      ctx.moveTo(x + dx * k, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + dy * k);
      ctx.stroke();
    }
    return;
  }
  // Playing: a faint edge, so players can see where the level ends.
  ctx.strokeStyle = '#444';
  ctx.lineWidth = 4;
  ctx.strokeRect(0, 0, WORLD_W, WORLD_H);
  ses.draw(ctx, { det: app.det, now, alpha: between() });
  app.effects.draw(ctx);
  drawHud(ctx, ses.hud());
  const ch = currentChallenge();
  if (ch) {
    // The challenge's name along the top of the board.
    ctx.save();
    ctx.font = 'bold 22px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#ffd23f';
    ctx.fillText(`${ch.icon} ${ch.title}`, WORLD_W / 2, 10);
    ctx.restore();
  }
  if (ses.state === 'won' || ses.state === 'over') {
    const card = ses.endCard();
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 64px system-ui, sans-serif';
    ctx.lineWidth = 8;
    ctx.strokeStyle = '#000';
    ctx.strokeText(card.title, WORLD_W / 2, WORLD_H / 2);
    ctx.fillStyle = card.won ? '#ffd23f' : '#ff5a5a';
    ctx.fillText(card.title, WORLD_W / 2, WORLD_H / 2);
    ctx.restore();
  }
}

// The projector window talks to this window through these.
window.paperArcade = {
  projectorReady(win, canvas) { projector.attach(win, canvas); },
  tick: projectorFrame,
  keyDown(e) {
    if (e.code === 'KeyF' && !e.repeat) {
      const d = projector.win?.document;
      if (d) (d.fullscreenElement ? d.exitFullscreen() : d.documentElement.requestFullscreen?.())?.catch?.(() => {});
    }
    onKeyDown(e);
  },
  keyUp(e) { input.keyUp(e.code); },
  clearKeys() { input.clear(); },
};
window.addEventListener('pagehide', () => projector.close());

// ---------------------------------------------------------------- main loop
let last = performance.now();
let acc = 0;
// Moves the game on to the present moment, in fixed steps of 1/60 s. Both
// windows call this before drawing, so the game keeps going if either one is
// covered up, and each window draws on its own screen's timing.
function update() {
  const now = performance.now();
  const dt = Math.min(100, now - last);
  last = now;
  if (dt <= 0) return;
  if (!isActive('play') || !app.source) return;
  if (app.mode === 'build') scan();
  const pad = padButtonsPressed(padState);
  if (pad.start) setMode(app.mode === 'play' ? 'build' : 'play');
  if (pad.restart) restart();
  acc += dt;
  while (acc >= STEP_MS) {
    acc -= STEP_MS;
    const inp = input.read();
    const ses = app.session;
    if (ses) {
      const before = ses.state;
      ses.update(inp, app.effects, app.sfx);
      const after = ses.state;
      if (before !== after && (after === 'won' || after === 'over')) setTimeout(() => showEnd(after), after === 'won' ? 900 : 1100);
      // A (or up) on the end screen = play again
      if (!$('win').hidden && (inp.aPressed || inp.upPressed)) restart();
    }
    app.effects.update();
    updateCamera();
  }
}
// How far between the last game step and the next one we are (0..1), so
// moving things can be drawn smoothly whatever the screen's refresh rate.
const between = () => Math.min(1, acc / STEP_MS);

// This window: the laptop / main screen.
function frame() {
  update();
  const now = performance.now();
  if (app.source?.sizeChanged) cameraTurned();
  if (isActive('setup')) { drawSetup(); if (app.projMode) drawBoardPreview(); }
  if (isActive('play') && app.source) drawScene(now);
  requestAnimationFrame(frame);
}
// The projector window, on the projector's timing.
function projectorFrame() {
  if (!app.projMode) return;
  update();
  const now = performance.now();
  projector.render((ctx) => drawProjected(ctx, now));
}
requestAnimationFrame(frame);
updateFixPanel();

// For debugging in the browser console.
window.gameApp = app;
window.gameProjector = projector;
