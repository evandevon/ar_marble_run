// Projector mode: a second window shown by the projector, and the automatic
// line-up that works out where the projected picture lands in the camera view.
//
//   Line up     One picture: black. The next: nine white dots in a grid. The
//               camera finds them all at once by comparing the two. A third
//               picture shows just two of them (top-left corner, top middle),
//               which says which way round the camera is, so Rotate and Flip
//               don't matter. Nine points give a best-fit perspective map from
//               projector pixels to camera pixels. Each picture is taken as
//               soon as the camera has settled, so it takes a second or two.
//               If anything looks off (a reflection, someone walking past),
//               it falls back to showing the dots one at a time.
//   The level   is a rectangle of the projected picture (the paper's shape,
//               as large as fits). Its four corners in the camera view become
//               the setup corners, so scanning works exactly as in screen mode,
//               and anything drawn at a level position is projected on top of
//               the ink at that position.

import { fitHomography, applyHomography } from './homography.js';

const GRID = [0.1, 0.5, 0.9];       // dot positions, as fractions of the window
const DOT_R = 0.035;                // dot radius, as a fraction of the window's shorter side
const POLL_MS = 45;                 // how often to look at the camera while waiting
const MAX_WAIT_MS = 1500;           // give up waiting for a picture after this
const MARGIN = 0.03;                // gap around the level inside the projected picture

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export class Projector {
  constructor({ worldW, worldH, onState }) {
    this.worldW = worldW;
    this.worldH = worldH;
    this.win = null;
    this.canvas = null;
    this.pattern = null;    // what to show while lining up: { kind: 'black' } or { kind: 'dots', pts, r }
    this.cal = null;        // { w, h, rect, H } from the last line-up
    this.onState = onState || (() => {});
  }

  get open() { return !!this.win && !this.win.closed && !!this.canvas; }
  // The window's size in CSS pixels.
  size() { return this.open ? { w: this.win.innerWidth, h: this.win.innerHeight } : null; }
  get fullscreen() { return this.open && !!this.win.document.fullscreenElement; }
  // The window changed size since the line-up (e.g. it went full screen after).
  get stale() {
    const s = this.size();
    return !!(this.cal && s && (Math.abs(s.w - this.cal.w) > 2 || Math.abs(s.h - this.cal.h) > 2));
  }

  // Must be called from a click (pop-up blockers). With two screens, Chrome
  // and Edge can put the window straight onto the other one (the projector),
  // after asking once. Resolves to { ok, retry }: retry means the browser asked
  // for permission first and the click needs repeating.
  async openWindow() {
    if (this.open) { this.win.focus(); return { ok: true }; }
    let features = 'popup,width=960,height=600';
    let asked = false;
    if (window.screen.isExtended && 'getScreenDetails' in window) {
      try {
        let state = 'prompt';
        try { state = (await navigator.permissions.query({ name: 'window-management' })).state; } catch { /* older name or unsupported */ }
        if (state !== 'denied') {
          asked = state === 'prompt';
          const d = await window.getScreenDetails();
          const others = d.screens.filter((sc) => sc !== d.currentScreen);
          const target = others.find((sc) => !sc.isPrimary) || others[0];
          if (target) {
            features = `left=${target.availLeft},top=${target.availTop},width=${target.availWidth},height=${target.availHeight},fullscreen`;
          }
        }
      } catch { /* not allowed: open normally */ }
    }
    const w = window.open('projector.html', 'paper-arcade-projector', features);
    if (!w) return { ok: false, retry: asked };
    this.win = w;
    this.canvas = null;
    return { ok: true };
  }
  close() {
    if (this.win && !this.win.closed) this.win.close();
    this.win = null;
    this.canvas = null;
  }
  // Called by projector.html once its canvas exists.
  attach(win, canvas) {
    this.win = win;
    this.canvas = canvas;
    win.addEventListener('resize', () => this.onState());
    win.document.addEventListener('fullscreenchange', () => this.onState());
    win.addEventListener('pagehide', () => { if (this.win === win) { this.canvas = null; this.onState(); } });
    this.onState();
  }

  // The level's rectangle inside a w x h window: the paper's shape, as large as fits.
  static levelRect(w, h, worldW, worldH) {
    const aw = w * (1 - 2 * MARGIN), ah = h * (1 - 2 * MARGIN);
    const s = Math.min(aw / worldW, ah / worldH);
    const rw = worldW * s, rh = worldH * s;
    return { x: (w - rw) / 2, y: (h - rh) / 2, w: rw, h: rh, s };
  }

  // ------------------------------------------------------------ lining up
  // capture() returns the current camera ImageData. progress(text) reports
  // along the way. Resolves to { ok, msg, corners?, error? }.
  async lineUp(capture, progress = () => {}) {
    if (!this.open) return { ok: false, msg: 'Open the projector window first.' };
    const { w, h } = this.size();
    const r = DOT_R * Math.min(w, h);
    const targets = [];
    for (const fy of GRID) for (const fx of GRID) targets.push({ x: fx * w, y: fy * h });
    const t0 = performance.now();
    try {
      progress('Lining up… keep the camera still.');
      this.pattern = { kind: 'black' };
      const base = await settled(capture);
      let found = await this.oneShot(capture, base, targets, r);
      let fit = found && check(found, base.w);
      if (!fit) {
        progress('Taking a closer look, one dot at a time…');
        found = await this.oneByOne(capture, base, targets, r, progress);
        fit = found.length >= 6 && check(found, base.w);
        if (!fit) {
          return { ok: false, msg: (found.length < 6
            ? (found.length
              ? `The camera only saw ${found.length} of the 9 dots. Point it so it sees the whole projected picture, dim the lights a little, and try again.`
              : 'The camera couldn’t see the projected dots. Check the projector window is on the projector and full screen, and that the camera can see the board.')
            : 'The dots didn’t line up neatly (something moved, or the board isn’t flat). Keep the camera still and try again.')
            + ' Or use Line up by hand.' };
        }
      }
      const { H, err } = fit;
      const rect = Projector.levelRect(w, h, this.worldW, this.worldH);
      const corners = [
        [rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x + rect.w, rect.y + rect.h], [rect.x, rect.y + rect.h],
      ].map(([x, y]) => applyHomography(H, x, y));
      const outside = corners.some((c) => c.x < -2 || c.y < -2 || c.x > base.w + 2 || c.y > base.h + 2);
      this.cal = { w, h, rect, H, err };
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      let msg = `Lined up ✓ in ${secs} s (accurate to about ${Math.max(1, Math.round(err))} camera pixel${Math.round(err) > 1 ? 's' : ''}).`;
      if (found.length < 9) msg += ` ${9 - found.length} dot${found.length < 8 ? 's were' : ' was'} missed; if the game doesn’t sit on the drawing, line up again.`;
      if (outside) msg += ' The camera can’t see all of the projected picture: move it back, or the edges won’t be scanned.';
      return { ok: true, msg, corners, error: err };
    } catch (e) {
      return { ok: false, msg: 'Lining up failed: ' + (e.message || e) };
    } finally {
      this.pattern = null;
    }
  }

  // All nine dots in one picture, then two of them to tell which is which.
  async oneShot(capture, base, targets, r) {
    this.pattern = { kind: 'dots', pts: targets, r };
    const all = await steady(capture, base, 9);
    if (!all) return null;
    this.pattern = { kind: 'dots', pts: [targets[0], targets[1]], r };   // top-left corner, top middle
    const marks = await steady(capture, base, 2);
    this.pattern = { kind: 'black' };
    if (!marks) return null;
    const order = identify(all, marks, base.w);
    return order && order.map((cam, i) => ({ proj: targets[i], cam }));
  }

  // The careful way: one dot at a time.
  async oneByOne(capture, base, targets, r, progress) {
    const found = [];
    for (let i = 0; i < targets.length; i++) {
      progress(`Finding dot ${i + 1} of ${targets.length}…`);
      this.pattern = { kind: 'dots', pts: [targets[i]], r };
      const spot = await steady(capture, base, 1);
      if (spot) found.push({ proj: targets[i], cam: spot[0] });
      this.pattern = { kind: 'black' };
      await settled(capture, 600);
    }
    return found;
  }

  // ------------------------------------------------------------ by hand
  // Show the level's frame with numbered corners, for clicking in the camera
  // picture. Returns the frame (window pixels).
  showFrame() {
    if (!this.open) return null;
    const { w, h } = this.size();
    this.pattern = { kind: 'frame', rect: Projector.levelRect(w, h, this.worldW, this.worldH) };
    return this.pattern.rect;
  }
  hideFrame() { if (this.pattern?.kind === 'frame') this.pattern = null; }
  // The corners were clicked by hand.
  setManual() {
    const { w, h } = this.size();
    this.cal = { w, h, rect: Projector.levelRect(w, h, this.worldW, this.worldH), H: null, err: 0, manual: true };
    this.hideFrame();
  }

  // ------------------------------------------------------------ drawing
  // drawLevel(ctx) draws the game in level coordinates (0..worldW, 0..worldH)
  // onto a black background. Returns false if there's nothing to draw into.
  render(drawLevel) {
    if (!this.open) return false;
    const win = this.win, cv = this.canvas;
    const dpr = win.devicePixelRatio || 1;
    const w = win.innerWidth, h = win.innerHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    const p = this.pattern;
    if (p) {
      if (p.kind === 'frame') {
        drawFrame(ctx, p.rect);
        return true;
      }
      if (p.kind === 'dots') {
        ctx.fillStyle = '#fff';
        for (const d of p.pts) {
          ctx.beginPath();
          ctx.arc(d.x, d.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      return true;
    }
    if (!this.cal) {
      message(ctx, w, h, ['Projector window', 'Make this window full screen on the projector (click here),', 'then press “Line up” on the main screen.']);
      return true;
    }
    if (this.stale) {
      message(ctx, w, h, ['This window changed size', 'Press “Line up” on the main screen again.']);
      return true;
    }
    const r = this.cal.rect;
    ctx.save();
    ctx.translate(r.x, r.y);
    ctx.scale(r.s, r.s);
    drawLevel(ctx);
    ctx.restore();
    return true;
  }
}

// The level's area, lit, with big numbered corners to click.
function drawFrame(ctx, r) {
  ctx.fillStyle = '#5a5a5a';
  ctx.fillRect(r.x, r.y, r.w, r.h);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 4;
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  const k = Math.min(r.w, r.h) * 0.09;
  const corners = [[r.x, r.y, 1, 1], [r.x + r.w, r.y, -1, 1], [r.x + r.w, r.y + r.h, -1, -1], [r.x, r.y + r.h, 1, -1]];
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${k * 0.8}px system-ui, sans-serif`;
  corners.forEach(([x, y, dx, dy], i) => {
    // a bright L exactly on the corner
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(x + dx * k, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * k);
    ctx.stroke();
    // and its number just inside
    const cx = x + dx * k * 1.1, cy = y + dy * k * 1.1;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(cx, cy, k * 0.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#000';
    ctx.fillText(String(i + 1), cx, cy + k * 0.04);
  });
}

function message(ctx, w, h, lines) {
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  const size = Math.max(16, Math.min(w, h) * 0.05);
  lines.forEach((t, i) => {
    ctx.font = `${i ? '' : 'bold '}${i ? size * 0.55 : size}px system-ui, sans-serif`;
    ctx.fillText(t, w / 2, h / 2 + (i ? size * 0.4 + i * size * 0.8 : -size * 0.6));
  });
  ctx.restore();
}

// Wait until the camera picture stops changing (the projector and camera have
// caught up), then average two frames to smooth out the camera's grain.
async function settled(capture, maxMs = 1200) {
  const t0 = performance.now();
  let prev = luminance(capture());
  await wait(120);
  for (;;) {
    await wait(POLL_MS);
    const now = luminance(capture());
    const still = meanChange(prev, now) < 1.2;
    prev = now;
    if (still || performance.now() - t0 > maxMs) break;
  }
  await wait(POLL_MS);
  const b = luminance(capture());
  for (let j = 0; j < b.L.length; j++) b.L[j] = (b.L[j] + prev.L[j]) / 2;
  return b;
}
function meanChange(a, b) {
  let s = 0;
  for (let j = 0; j < a.L.length; j += 7) s += Math.abs(a.L[j] - b.L[j]);
  return s / (a.L.length / 7);
}

// Wait until exactly n dots show, in the same places twice running.
// Returns their centres (camera pixels), or null if that never happens.
async function steady(capture, base, n) {
  const t0 = performance.now();
  let last = null;
  while (performance.now() - t0 < MAX_WAIT_MS) {
    await wait(POLL_MS);
    const spots = findSpots(base, luminance(capture()));
    if (spots.length !== n) { last = null; continue; }
    if (last && spots.every((s) => last.some((q) => Math.hypot(s.x - q.x, s.y - q.y) < base.w * 0.006))) return spots;
    last = spots;
  }
  return null;
}

// Fit the map and check it matches what was seen.
function check(found, camW) {
  const H = fitHomography(found.map((f) => f.proj), found.map((f) => f.cam));
  const err = found.reduce((s, f) => {
    const p = applyHomography(H, f.proj.x, f.proj.y);
    return s + Math.hypot(p.x - f.cam.x, p.y - f.cam.y);
  }, 0) / found.length;
  return err <= camW * 0.012 ? { H, err } : null;
}

// Put nine dots seen by the camera into grid order (left to right, top to
// bottom as projected), whichever way round the camera is. marks are the two
// dots shown on their own: the top-left corner and the top middle.
export function identify(spots, marks, camW) {
  const area = (q) => {
    // largest area over the three ways of joining four points
    let best = 0;
    for (const o of [[0, 1, 2, 3], [0, 1, 3, 2], [0, 2, 1, 3]]) {
      let a = 0;
      for (let i = 0; i < 4; i++) {
        const p = q[o[i]], n = q[o[(i + 1) % 4]];
        a += p.x * n.y - n.x * p.y;
      }
      best = Math.max(best, Math.abs(a) / 2);
    }
    return best;
  };
  // The corners: the four dots that enclose the most area.
  let corners = null, best = -1;
  for (let a = 0; a < 9; a++) for (let b = a + 1; b < 9; b++) for (let c = b + 1; c < 9; c++) for (let d = c + 1; d < 9; d++) {
    const q = [spots[a], spots[b], spots[c], spots[d]];
    const v = area(q);
    if (v > best) { best = v; corners = q; }
  }
  // Put them in order round the edge.
  const cx = corners.reduce((s, p) => s + p.x, 0) / 4, cy = corners.reduce((s, p) => s + p.y, 0) / 4;
  corners.sort((p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx));
  const rest = spots.filter((p) => !corners.includes(p));
  const take = (x, y) => {
    let k = -1, bd = Infinity;
    rest.forEach((p, i) => { const d = Math.hypot(p.x - x, p.y - y); if (d < bd) { bd = d; k = i; } });
    return rest.splice(k, 1)[0];
  };
  // Middle of each edge, then the centre.
  const mids = corners.map((p, i) => { const q = corners[(i + 1) % 4]; return take((p.x + q.x) / 2, (p.y + q.y) / 2); });
  const centre = rest[0];
  // Which corner is top-left, and which way round the edge is "right".
  const near = (m) => {
    let k = null, bd = camW * 0.03;
    for (const p of spots) { const d = Math.hypot(p.x - m.x, p.y - m.y); if (d < bd) { bd = d; k = p; } }
    return k;
  };
  const m = marks.map(near);
  if (m.includes(null)) return null;
  const ci = corners.findIndex((p) => m.includes(p));
  const mi = mids.findIndex((p) => m.includes(p));
  if (ci < 0 || mi < 0) return null;
  // The top middle sits on the edge from top-left to top-right.
  let dir;
  if (mi === ci) dir = 1;                       // edge ci -> ci+1
  else if (mi === (ci + 3) % 4) dir = -1;       // edge ci-1 -> ci
  else return null;
  const C = (k) => corners[((ci + dir * k) % 4 + 4) % 4];
  const M = (k) => dir === 1 ? mids[(ci + k) % 4] : mids[((ci - 1 - k) % 4 + 4) % 4];
  // corners: TL=C(0) TR=C(1) BR=C(2) BL=C(3); edges: top=M(0) right=M(1) bottom=M(2) left=M(3)
  return [C(0), M(0), C(1), M(3), centre, M(1), C(3), M(2), C(2)];
}

// Brightness of every pixel, at half size (plenty for finding dots).
function luminance(img) {
  const w = img.width >> 1, h = img.height >> 1, d = img.data, sw = img.width;
  const L = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const j = ((y * 2 + oy) * sw + x * 2 + ox) * 4;
      s += d[j] * 0.3 + d[j + 1] * 0.59 + d[j + 2] * 0.11;
    }
    L[y * w + x] = s / 4;
  }
  return { L, w: w * 2, h: h * 2, hw: w, hh: h };
}

// The projected dots: patches that got much brighter than the black picture.
// Returns their centres in camera pixels (an empty list if nothing clear).
export function findSpots(base, now) {
  const { hw: w, hh: h } = base;
  if (now.hw !== w || now.hh !== h) return [];
  const diff = new Float32Array(w * h);
  let max = 0, sum = 0;
  for (let i = 0; i < diff.length; i++) {
    const d = now.L[i] - base.L[i];
    diff[i] = d;
    sum += d;
    if (d > max) max = d;
  }
  const mean = sum / diff.length;   // the whole picture got brighter (exposure): ignore that part
  if (max - mean < 18) return [];
  const thr = mean + (max - mean) * 0.35;
  // Join bright pixels that touch into patches.
  const seen = new Uint8Array(w * h);
  const blobs = [];
  const stack = [];
  for (let i = 0; i < diff.length; i++) {
    if (seen[i] || diff[i] <= thr) continue;
    let n = 0, sx = 0, sy = 0, sw = 0;
    seen[i] = 1;
    stack.push(i);
    while (stack.length) {
      const j = stack.pop();
      const x = j % w, y = (j - x) / w, wt = diff[j] - thr;
      n++; sx += x * wt; sy += y * wt; sw += wt;
      for (const k of [j - 1, j + 1, j - w, j + w]) {
        if (k < 0 || k >= diff.length || seen[k] || diff[k] <= thr) continue;
        if ((k === j - 1 && x === 0) || (k === j + 1 && x === w - 1)) continue;
        seen[k] = 1;
        stack.push(k);
      }
    }
    if (n > diff.length * 0.05) return [];       // a big change: someone walking past
    if (n >= 3) blobs.push({ x: sx / sw * 2 + 1, y: sy / sw * 2 + 1, n });
  }
  if (!blobs.length) return [];
  // Drop specks much smaller than a typical dot.
  const sizes = blobs.map((b) => b.n).sort((a, b) => a - b);
  const typical = sizes[sizes.length >> 1];
  return blobs.filter((b) => b.n >= typical * 0.25);
}
