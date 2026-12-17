// Projector mode: a second window shown by the projector, and lining it up
// with the camera.
//
//   Line up     The projector shows the level's frame, lit, with corners
//               numbered 1 to 4. The teacher clicks them in the camera picture,
//               in order. Those four points are the setup corners, so scanning
//               works exactly as in screen mode, and anything drawn at a level
//               position is projected on top of the ink at that position.
//   The level   is a rectangle of the projected picture (the paper's shape,
//               as large as fits).

const MARGIN = 0.03;                // gap around the level inside the projected picture

export class Projector {
  constructor({ worldW, worldH, onState }) {
    this.worldW = worldW;
    this.worldH = worldH;
    this.win = null;
    this.canvas = null;
    this.pattern = null;    // while lining up: { kind: 'frame', rect }
    this.cal = null;        // { w, h, rect } from the last line-up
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
    this.cal = { w, h, rect: Projector.levelRect(w, h, this.worldW, this.worldH) };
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
    if (p?.kind === 'frame') {
      drawFrame(ctx, p.rect);
      return true;
    }
    const say = this.wallMessage?.();
    if (say) {
      message(ctx, w, h, say);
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
