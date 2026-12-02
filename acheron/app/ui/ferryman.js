/* Acheron Transfer: pixel ferryman progress animation (black squares only).
   Environment: dead tree, stone column with brazier, dotted route under the water.
   Ferryman and boat: plant, lean, lift; basket; waves at the X when done; snapped pole on failure.
   River scale: the river is as many pixels wide as he would cover at his normal pace in the
   expected crossing time (size / speed), and the squares shrink to fit it, so big or slow
   transfers are drawn zoomed out and he never crawls.
   Use:  const f = new Ferryman.Ferry(canvas, { onScale(info) {} });
         f.plan(totalBytes, bytesPerSecond); f.setProgress(0..1); f.setState('crossing'|'done'|'failed'); f.jump(p) */
window.Ferryman = (() => {
  const SCENE_H = 36;          // rows the shore scene needs; extra rows above are sky
  const PACE = 4;              // world pixels per second at his normal pace
  const STROKE = 1500;         // ms per push
  const RECOVER = 320;         // ms to lift and replant the pole
  const MAX_CSS_PX = 6;        // biggest square, in CSS pixels (close up)
  const X0 = 23, RIGHT = 52;   // boat left edge at 0% is X0, at 100% is COLS - RIGHT
  const INK = [13, 9, 5];

  const pts = (rows) => { const o = []; rows.forEach((r, y) => { for (let x = 0; x < r.length; x++) if (r[x] === '#') o.push([x, y]); }); return o; };
  const MAN = pts(['...###...','..######.','..###..#.','..###....','..#####..','.#######.','########.','.#######.','..######.','..######.','..######.','.########','.##...##.']);
  const LEAN = MAN.map(([x, y]) => y < 5 ? [x + 1, y] : [x, y]);
  const SLUMP = MAN.map(([x, y]) => y < 5 ? [x + 1, y + 1] : [x, y]);
  const WAVE_A = MAN.concat([[8,5],[8,4],[8,3],[8,2],[8,1]]);
  const WAVE_B = MAN.concat([[8,5],[8,4],[9,3],[9,2],[10,1]]);
  const BASKET = pts(['..#..##....','.###.##.#..','###########','#.#.#.#.#.#','##.#.#.#.##','#.#.#.#.#.#','##.#.#.#.##','#.#.#.#.#.#','##.#.#.#.##','.#########.']);
  const HULL = (() => { const r = ['#' + '.'.repeat(26) + '#', '#'.repeat(28)]; let s = ''; for (let x = 0; x < 28; x++) s += (x % 4 === 0 || x === 27) ? '#' : '.'; r.push(s, '.' + '#'.repeat(26) + '.', '...' + '#'.repeat(22) + '...'); return pts(r); })();
  const TREE = pts(['#.....#..','.#...#..#','.#..#..#.','..#.#.#..','...###...','....##...','....#....','...##....','...##....','...##....','..####...']);
  const FLAME = [pts(['.#.','##.','###']), pts(['#..','.##','###']), pts(['..#','##.','###']), pts(['.#.','.##','###'])];
  const XMARK = [[0,0],[2,0],[1,1],[0,2],[2,2]];

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const hash = (x, y) => { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return (h ^ (h >>> 16)) >>> 0; };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  class Ferry {
    constructor(canvas, opts = {}) {
      this.cv = canvas; this.ctx = canvas.getContext('2d'); this.opts = opts;
      this.off = document.createElement('canvas'); this.octx = this.off.getContext('2d');
      this.size = 1e9; this.rate = 40e6; this.ps = 0;
      this.mode = opts.moored ? 'moored' : 'crossing';
      this.target = opts.moored ? 1 : 0; this.shown = this.target; this.prev = this.shown;
      this.plant = null; this.recover = null; this.strokeT = 0; this.deliverStart = null; this.failAt = null; this.lastMove = -1e9;
      this.fit();
      if (window.ResizeObserver) new ResizeObserver(() => this.fit()).observe(canvas.parentElement);
      this.tick = this.tick.bind(this); requestAnimationFrame(this.tick);
    }
    plan(size, rate) { this.size = size; this.rate = rate; this.fit(true); }
    setProgress(p) {
      p = clamp(+p || 0, 0, 1);
      if (p < this.shown - 0.02) { this.shown = this.prev = p; this.plant = null; this.recover = null; }
      this.target = p;
    }
    jump(p) { this.target = this.shown = this.prev = clamp(p, 0, 1); this.plant = null; this.recover = null; }
    setState(s) {
      if (s === this.mode) return;
      if (s === 'done') this.target = 1;
      if (s !== 'done') this.deliverStart = null;
      this.failAt = s === 'failed' ? performance.now() : null;
      if (this.mode === 'failed') { this.plant = null; this.recover = null; }
      this.mode = s;
    }
    info() {
      const span = this.COLS - X0 - RIGHT, need = (this.size / Math.max(1, this.rate)) * PACE;
      return { cssPx: this.ps / this.dpr, maxCssPx: MAX_CSS_PX, bytesPerPx: this.size / span, span, need };
    }
    fit(animate) {
      const box = this.cv.parentElement, cssW = box.clientWidth; if (!cssW) return;
      const dpr = window.devicePixelRatio || 1, devW = Math.round(cssW * dpr);
      const maxPs = Math.max(1, Math.round((this.opts.cssPx || MAX_CSS_PX) * dpr));
      let ps = maxPs;
      if (!this.opts.cssPx) {
        const need = (this.size / Math.max(1, this.rate)) * PACE;   // world pixels he covers in the crossing at normal pace
        ps = clamp(Math.floor(devW / (need + X0 + RIGHT)), 1, maxPs);
      }
      const COLS = Math.floor(devW / ps);
      const minDev = Math.round((this.opts.minH ?? 150) * dpr);
      const ROWS = Math.floor(Math.max(SCENE_H * ps, minDev) / ps);
      if (ps === this.ps && COLS === this.COLS && ROWS === this.ROWS && devW === this.devW) return;
      const rezoom = this.ps && ps !== this.ps;
      Object.assign(this, { ps, COLS, ROWS, dpr, devW });
      this.cv.width = devW; this.cv.height = ROWS * ps;
      this.cv.style.height = (ROWS * ps / dpr) + 'px';
      this.ox = Math.floor((devW - COLS * ps) / 2);
      this.off.width = COLS; this.off.height = ROWS;
      this.img = this.octx.createImageData(COLS, ROWS); this.buf = new Uint8Array(COLS * ROWS);
      this.waves = Array.from({ length: Math.max(8, Math.round(COLS / 7)) }, (_, i) => ({ x: hash(i, 1) % COLS, y: 2 + (hash(i, 2) % 6), len: 2 + (hash(i, 3) % 3), v: 1 + (hash(i, 4) % 20) / 10 }));
      this.plant = null; this.recover = null;
      if (rezoom && animate && !reduce && this.cv.animate) this.cv.animate([{ opacity: 0.1 }, { opacity: 1 }], { duration: 450, easing: 'ease-out' });
      this.opts.onScale && this.opts.onScale(this.info());
    }

    px(x, y, v = 1) { x = Math.round(x); y = Math.round(y); if (x >= 0 && y >= 0 && x < this.COLS && y < this.ROWS) this.buf[y * this.COLS + x] = v; }
    sprite(list, ox, oy) { for (const [x, y] of list) this.px(ox + x, oy + y); }
    line(x0, y0, x1, y1, fn) {
      x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
      const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1; let err = dx + dy;
      for (;;) { fn(x0, y0); if (x0 === x1 && y0 === y1) break; const e2 = 2 * err; if (e2 >= dy) { err += dy; x0 += sx; } if (e2 <= dx) { err += dx; y0 += sy; } }
    }

    tick(now) {
      requestAnimationFrame(this.tick);
      const dt = this.last == null ? 0 : Math.min(100, now - this.last); this.last = now;
      if (!this.ps || !this.cv.offsetParent) return;               // hidden tab: skip drawing
      if (this.mode !== 'failed') {
        this.shown += (this.target - this.shown) * Math.min(1, dt / 200);
        if (Math.abs(this.target - this.shown) < 0.0004) this.shown = this.target;
      }
      if (this.shown > this.prev + 1e-7) this.lastMove = now;
      this.prev = this.shown;
      this.draw(now);
    }

    draw(now) {
      const { COLS, ROWS } = this, oy = ROWS - SCENE_H, WL = oy + 24, BED = oy + 31;
      const t = reduce ? 0 : now / 1000;
      this.buf.fill(0);
      const X1 = COLS - RIGHT, fx = Math.round(lerp(X0, X1, this.shown));
      const moving = this.mode === 'crossing' && now - this.lastMove < 500;
      const bob = reduce ? 0 : Math.floor(now / 760) % 2;
      const hx = fx + 17, hy = oy + 14 + bob, deck = oy + 20 + bob;
      if (this.mode === 'done' && this.shown >= 0.999 && this.deliverStart == null) this.deliverStart = now;
      const deliver = this.deliverStart == null ? 0 : clamp((now - this.deliverStart) / 900, 0, 1);

      // --- distant hills, only when zoomed out enough to have sky ---
      if (oy > 6) {
        const k = Math.min(1, (oy - 6) / 18);
        for (let x = 0; x < COLS; x += 3) {
          const h = 7 + 4 * Math.sin(x * 0.021 + 1.3) + 3 * Math.sin(x * 0.057) + 2 * Math.sin(x * 0.13 + 0.5);
          this.px(x, WL - 3 - Math.round(h * k * 0.7));
        }
      }
      // --- water (option 1) ---
      const s0 = 14, s1 = COLS - 14, sw = s1 - s0;
      for (let x = s0; x < s1; x++) if (((x + Math.floor(t * 2)) % 9) < 2) this.px(x, WL);
      for (const w of this.waves) {
        const x0 = s0 + ((((w.x - t * w.v) % sw) + sw) % sw);
        for (let i = 0; i < w.len; i++) if (x0 + i < s1) this.px(x0 + i, WL + w.y);
      }
      // --- shores, dead tree, column with brazier (option 1) ---
      const shoreTop = (x) => x < 13 ? WL - 5 : WL - 5 + (x - 12);
      for (let side = 0; side < 2; side++) {
        const X = (x) => side ? COLS - 1 - x : x;
        for (let x = 0; x <= 18; x++) {
          const top = shoreTop(x);
          for (let y = top; y < ROWS; y++) this.px(X(x), y, (y > top + 1 && hash(X(x), y - oy) % 7 === 0) ? 0 : 1);
          for (let y = top - 1; y >= 0; y--) this.px(X(x), y, 0);
          if (x < 13 && hash(X(x), 99) % 4 === 0) this.px(X(x), top - 1);
        }
        for (let x = 19; x <= 24; x++) for (let y = WL + (x - 18) * 2; y < ROWS; y++) this.px(X(x), y, hash(X(x), y - oy) % 6 === 0 ? 0 : 1);
        for (let x = 15; x <= 22; x++) this.px(X(x), WL - 2);
        for (const x of [16, 21]) for (let y = WL - 1; y <= WL + 2; y++) this.px(X(x), y);
      }
      this.sprite(TREE, 1, WL - 5 - 11);
      const c = COLS - 8, base = WL - 6;
      for (let x = c - 2; x <= c + 2; x++) { this.px(x, base); this.px(x, base - 9); }
      for (let y = base - 1; y >= base - 8; y--) { this.px(c - 1, y); this.px(c + 1, y); if (y % 2) this.px(c, y); }
      for (let x = c - 3; x <= c + 3; x++) this.px(x, base - 10);
      this.px(c - 3, base - 11); this.px(c + 3, base - 11);
      const lit = this.mode === 'done' && this.shown >= 0.999;
      if (lit) this.sprite(FLAME[Math.floor((reduce ? 0 : now / 1000) * 6) % 4], c - 1, base - 14);
      // X on the far dock, where the basket lands (option 2)
      if (deliver < 1 && this.mode !== 'moored') this.sprite(XMARK, COLS - 20, WL - 5);

      // --- dotted route under the water (option 1) ---
      const ry = ROWS - 3, a = 22, b = COLS - 23, m = Math.round(a + this.shown * (b - a));
      for (let x = a - 2; x <= b + 2; x++) for (let y = ry - 2; y <= ry + 2; y++) this.px(x, y, 0);
      for (let x = a; x <= b; x++) if (x <= m || ((x - a) % 4) < 2) this.px(x, ry);
      for (const q of [0.25, 0.5, 0.75]) { const xt = Math.round(a + q * (b - a)); this.px(xt, ry - 1); this.px(xt, ry + 1); }
      this.px(a, ry - 1); this.px(a, ry + 1);
      this.px(b - 1, ry - 1); this.px(b + 1, ry - 1); this.px(b - 1, ry + 1); this.px(b + 1, ry + 1); this.px(b, ry);
      this.px(m, ry - 2); this.px(m, ry - 1); this.px(m, ry + 1);

      // --- pole stroke timing: a steady rhythm whatever the scale ---
      if (this.mode === 'crossing') {
        if (this.plant == null) { this.plant = hx - 3; this.strokeT = now; }
        const d = hx - this.plant;
        if (!this.recover && (d > 13 || d < 0 || (moving && now - this.strokeT > STROKE))) this.recover = { from: this.plant, start: now };
        if (this.recover && now - this.recover.start >= RECOVER) { this.plant = hx - 3; this.recover = null; this.strokeT = now; }
      } else if (this.plant == null) this.plant = hx - 3;

      // --- boat (option 2) ---
      for (let x = fx - 1; x <= fx + 28; x++) this.px(x, WL, 0);
      if (moving && !reduce) {
        const k = Math.floor(now / 140) % 2;
        this.px(fx - 2 - k, WL); this.px(fx - 5 - k, WL); this.px(fx - 8, WL + 1 - k); this.px(fx + 28, WL - 1 + k);
      }
      this.sprite(HULL, fx, deck);
      for (let y = oy + 17; y <= oy + 19; y++) this.px(fx + 27, y + bob);
      [[26,14],[27,14],[28,14],[26,15],[28,15],[26,16],[27,16],[28,16]].forEach(([x, y]) => this.px(fx + x, oy + y + bob));
      if (this.mode !== 'failed' && (this.mode !== 'moored' || Math.floor(now / 400) % 2 || reduce)) this.px(fx + 27, oy + 15 + bob);

      if (this.mode !== 'moored') {
        if (deliver <= 0) this.sprite(BASKET, fx + 3, oy + 11 + bob);
        else this.sprite(BASKET, Math.round(lerp(fx + 3, COLS - 23, deliver)), Math.round(lerp(oy + 11 + bob, oy + 12, deliver) - 7 * Math.sin(Math.PI * deliver)));
      }

      const drawPole = (bx, by, tx, ty) => {
        const p = []; this.line(bx, by, tx, ty, (x, y) => p.push([x, y]));
        for (const [x, y] of p) if (y < deck && x < hx - 1) { this.px(x - 1, y, 0); this.px(x + 1, y, 0); }
        for (const [x, y] of p) if (y <= WL || y % 2 === 0) this.px(x, y);
      };
      let frame = MAN, pole;
      if (this.mode === 'failed') {
        frame = SLUMP;
        const dir = Math.atan2(hy - BED, hx - this.plant);
        pole = [hx - Math.cos(dir) * 5, hy - Math.sin(dir) * 5, hx + Math.cos(dir) * 3, hy + Math.sin(dir) * 3];
        const drift = this.failAt ? Math.min(30, (now - this.failAt) / 120) : 0;
        const sx = Math.round(fx - 6 - drift);
        for (let i = 0; i < 7; i++) this.px(sx + i, WL - 1);
      } else if (this.recover) {
        const k = clamp((now - this.recover.start) / RECOVER, 0, 1);
        const bx = lerp(this.recover.from, hx - 3, k), by = BED - 10 * Math.sin(Math.PI * k);
        const ang = Math.atan2(hy - by, hx - bx);
        pole = [bx, by, hx + Math.cos(ang) * 11, hy + Math.sin(ang) * 11];
      } else {
        const plant = (deliver >= 1 || this.mode === 'moored') ? hx - 1 : this.plant;
        const ang = Math.atan2(hy - BED, hx - plant);
        pole = [plant, BED, hx + Math.cos(ang) * 11, hy + Math.sin(ang) * 11];
        if (this.mode === 'crossing' && moving && (hx - plant > 7 || now - this.strokeT > STROKE * 0.35)) frame = LEAN;
      }
      if (this.mode === 'done' && deliver > 0) frame = (deliver < 1 || Math.floor(now / 380) % 2) ? WAVE_A : WAVE_B;
      this.sprite(frame, fx + 17, oy + 8 + bob);
      drawPole(...pole);

      // --- birds (option 1), more of them on a wider sky ---
      if (!reduce) {
        const n = Math.max(1, Math.floor(COLS / 140));
        for (let i = 0; i < n; i++) {
          const period = 22 + i * 7, u = ((t + i * 9) % period) / 8; if (u > 1) continue;
          const x = COLS + 4 - u * (COLS + 10), y = Math.round(oy * 0.45) + 4 + i * 4 + Math.round(Math.sin(u * 6) * 1.5);
          if (Math.floor(t * 5 + i) % 2) { this.px(x, y); this.px(x + 2, y); this.px(x + 1, y + 1); } else { this.px(x, y + 1); this.px(x + 1, y + 1); this.px(x + 2, y + 1); }
        }
      }

      // --- blit: ink squares on a transparent canvas, so the parchment shows through ---
      const d = this.img.data, buf = this.buf;
      for (let i = 0; i < buf.length; i++) { const j = i * 4; if (buf[i]) { d[j] = INK[0]; d[j + 1] = INK[1]; d[j + 2] = INK[2]; d[j + 3] = 255; } else d[j + 3] = 0; }
      this.octx.putImageData(this.img, 0, 0);
      this.ctx.clearRect(0, 0, this.cv.width, this.cv.height);
      this.ctx.imageSmoothingEnabled = false;
      this.ctx.drawImage(this.off, this.ox, 0, COLS * this.ps, ROWS * this.ps);
    }
  }
  return { Ferry, MAX_CSS_PX, PACE };
})();
