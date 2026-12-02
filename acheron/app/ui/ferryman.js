/* Acheron Transfer: the ferryman.
   Every file is a soul. Souls wait on the near shore; when a file starts, its soul
   carries a basket down to the dock, sets it in the boat and walks away. The boat
   follows that file's real progress, the basket is set down on the far shore at
   100%, and the ferryman rushes back for the next one.

   Usage: new Ferryman.Ferry(canvas, sim)
     sim = { files: [{size, done, status: wait|pass|done|turned}], phase, rate,
             overall(), bounds() }
     ferry.reset(fileIndexes, alreadyDelivered) / addSoul(i) / reorder(order) / fail(now)
     ferry.update(dt, now) and ferry.draw(now) every animation frame. */
/* =====================================================================
   Ferry: per-soul trips with baskets. Black pixel squares on a fixed-scale river.
   - every file still waiting is a soul in line on the near shore (idle loops from "Souls on the Shore")
   - when its file starts, the front soul picks up its basket, walks down to the dock and sets it in the boat
     (the same basket as the combined mockup), then walks away
   - the boat follows that file's real progress; at 100% the basket is set down on the far shore
   - the next file is already moving, so the ferryman rushes back, then poles faster the further behind
     he is, catching up by about halfway through that file
   ===================================================================== */
const Ferry = (() => {
  const ROWS = 40, OY = 4;
  const WL = OY + 24, ST = WL - 5, BED = OY + 31, FEET = ST - 1, DOCK_FEET = WL - 3;
  const STROKE = 1500, RECOVER = 320;
  const HAND = 0.6, UNLOAD = 0.75, BACK = 1.15;  // seconds
  const VMAX = 1 / 1.4;                           // fastest: whole river in 1.4 s
  const WALK = 11, LOOP = 6;
  const INK = [13, 9, 5];
  const reduce = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const hash = (x, y) => { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return (h ^ (h >>> 16)) >>> 0; };

  const pts = (rows, oy = 0) => { const o = []; rows.forEach((r, y) => { for (let x = 0; x < r.length; x++) if (r[x] === '#') o.push([x, y + oy]); }); return o; };
  // souls (from "Souls on the Shore"): plain man, 6 wide, anchored by the bottom row
  const sprite = (rows) => pts(rows, -(rows.length - 1));
  const F = {
    rest:  sprite(['..###.','..####','..###.','..##..','.####.','######','#.##.#','#.##.#','..##..','.#..#.','.#..#.','.##.##']),
    look:  sprite(['.###..','####..','.###..','..##..','.####.','######','#.##.#','#.##.#','..##..','.#..#.','.#..#.','.##.##']),
    sag:   sprite(['..###.','..####','..###.','.####.','######','#.##.#','#.##.#','..##..','.#..#.','.#..#.','.##.##']),
    reach: sprite(['..###..','..####.','..###.#','..##.#.','.#####.','#####..','#.##...','#.##...','..##...','.#..#..','.#..#..','.##.##.']),
    tip:   sprite(['..###.','..####','..###.','..##..','.####.','######','#.##.#','#.##.#','..##..','.#..#.','.#..#.','.#..#.','..#..#']),
    tap:   sprite(['..###.','..####','..###.','..##..','.####.','######','#.##.#','#.##.#','..##..','.#..#.','.#..##','.##...']),
    walkA: sprite(['..###.','..####','..###.','..##..','.####.','######','#.##..','..##.#','..##..','.#..#.','#....#','#....#']),
    walkB: sprite(['..###.','..####','..###.','..##..','.####.','.####.','.###..','.###..','..##..','..##..','..##..','..###.']),
    hop:   sprite(['..###.','..####','..###.','..##..','.####.','######','#.##.#','#.##.#','..##..','.####.','.#..#.','......']),
    carry: sprite(['#.###.','#.####','#.###.','#.##..','######','.####.','..##.#','..##.#','..##..','.#..#.','.#..#.','.##.##']),
    carryW: sprite(['#.###.','#.####','#.###.','#.##..','######','.####.','..##..','..##..','..##..','.#..#.','#....#','#....#']),
  };
  // gestures: [frame, ms, dx]; each starts and ends in the rest pose
  const G = {
    look:      [['rest',80],['look',1000],['rest',80]],
    lookShort: [['look',600]],
    sag:       [['sag',1500]],
    reach:     [['reach',320],['rest',140],['reach',420]],
    give:      [['reach',700]],
    tiptoe:    [['tip',350],['rest',150],['tip',700]],
    step:      [['walkB',180],['rest',220],['walkB',180],['rest',200]],
    tap:       [['tap',160],['rest',160],['tap',160],['rest',160],['tap',160],['rest',160],['tap',160]],
    shiver:    [['rest',70,1],['rest',70,0],['rest',70,-1],['rest',70,0],['rest',70,1],['rest',70,0],['rest',70,-1],['rest',70,0]],
  };
  for (const k in G) G[k].dur = G[k].reduce((a, f) => a + f[1], 0) / 1000;
  const SCHED = {
    1: [[[0.4,'look'],[1.8,'shiver'],[2.6,'sag'],[4.6,'reach']]],
    2: [[[0.3,'reach'],[2.6,'lookShort'],[4.2,'sag']], [[1.2,'step'],[3.0,'tiptoe'],[4.9,'shiver']]],
    3: [[[0.2,'tap'],[3.4,'reach']], [[1.0,'sag'],[4.2,'step']], [[2.0,'tiptoe'],[4.8,'shiver']]],
    4: [[[0.4,'sag'],[3.6,'tap']], [[1.4,'lookShort'],[4.6,'step']], [[0.9,'shiver'],[2.0,'tiptoe']], [[2.8,'look'],[4.8,'step']]],
    5: [[[0.2,'tap'],[3.9,'reach']], [[1.3,'lookShort'],[4.4,'sag']], [[0.6,'sag'],[3.0,'step']], [[2.2,'tiptoe'],[5.0,'shiver']], [[1.0,'step'],[3.4,'look']]],
  };
  // ferryman, boat and basket: exactly as the combined mockup
  const MAN = pts(['...###...','..######.','..###..#.','..###....','..#####..','.#######.','########.','.#######.','..######.','..######.','..######.','.########','.##...##.']);
  const LEAN = MAN.map(([x, y]) => y < 5 ? [x + 1, y] : [x, y]);
  const SLUMP = MAN.map(([x, y]) => y < 5 ? [x + 1, y + 1] : [x, y]);
  const WAVE_A = MAN.concat([[8,5],[8,4],[8,3],[8,2],[8,1]]);
  const WAVE_B = MAN.concat([[8,5],[8,4],[9,3],[9,2],[10,1]]);
  const BASKET = pts(['..#..##....','.###.##.#..','###########','#.#.#.#.#.#','##.#.#.#.##','#.#.#.#.#.#','##.#.#.#.##','#.#.#.#.#.#','##.#.#.#.##','.#########.']);
  const HULL = (() => { const r = ['#' + '.'.repeat(26) + '#', '#'.repeat(28)]; let s = ''; for (let x = 0; x < 28; x++) s += (x % 4 === 0 || x === 27) ? '#' : '.'; r.push(s, '.' + '#'.repeat(26) + '.', '...' + '#'.repeat(22) + '...'); return pts(r); })();
  const LANTERN = [[26,14],[27,14],[28,14],[26,15],[28,15],[26,16],[27,16],[28,16],[27,17],[27,18],[27,19]];
  const TREE = pts(['#.....#..','.#...#..#','.#..#..#.','..#.#.#..','...###...','....##...','....#....','...##....','...##....','...##....','..####...']);
  const FLAME = [pts(['.#.','##.','###']), pts(['#..','.##','###']), pts(['..#','##.','###']), pts(['.#.','.##','###'])];
  const XMARK = [[0,0],[2,0],[1,1],[0,2],[2,2]];

  class Ferry {
    constructor(canvas, sim) {
      this.cv = canvas; this.ctx = canvas.getContext('2d'); this.sim = sim; this.T = 0;
      this.off = document.createElement('canvas'); this.octx = this.off.getContext('2d');
      this.reset([]);
      this.fit();
      if (window.ResizeObserver) new ResizeObserver(() => this.fit()).observe(canvas.parentElement);
    }
    reset(fileIdx, already = 0) {
      this.line = fileIdx.map(f => this.newSoul(f));
      this.leaving = []; this.loader = null; this.flying = [];
      this.pile = Math.min(4, already);
      this.state = 'dock'; this.b = 0; this.dir = 1; this.carry = null;
      this.plant = null; this.recover = null; this.strokeT = 0; this.lastMove = -1e9; this.failAt = null;
      this.reflow(false);
    }
    addSoul(f) { const s = this.newSoul(f); s.x = -12 - 9 * Math.max(0, this.line.length - this.maxShown()); this.line.push(s); this.reflow(true); }
    newSoul(f) { return { f, x: null, y: FEET, dir: 1, mode: 'idle', path: [], delay: 0, cur: null, ready: false, ptl: this.T % LOOP, dist: 0, hop: false, targetX: null }; }
    fit() {
      const cssW = this.cv.parentElement.clientWidth; if (!cssW) return;
      const dpr = window.devicePixelRatio || 1, devW = Math.round(cssW * dpr);
      const ps = Math.max(1, Math.round((cssW < 640 ? 2 : 3) * dpr));
      const COLS = Math.floor(devW / ps);
      if (ps === this.ps && COLS === this.COLS && devW === this.devW) return;
      Object.assign(this, { ps, COLS, dpr, devW, L: COLS >= 240 ? 50 : 36 });
      this.cv.width = devW; this.cv.height = ROWS * ps; this.cv.style.height = (ROWS * ps / dpr) + 'px';
      this.ox = Math.floor((devW - COLS * ps) / 2);
      this.off.width = COLS; this.off.height = ROWS;
      this.img = this.octx.createImageData(COLS, ROWS); this.buf = new Uint8Array(COLS * ROWS);
      this.waves = Array.from({ length: Math.max(8, Math.round(COLS / 7)) }, (_, i) => ({ x: hash(i, 1) % COLS, y: 2 + (hash(i, 2) % 6), len: 2 + (hash(i, 3) % 3), v: 1 + (hash(i, 4) % 20) / 10 }));
      this.plant = null; this.recover = null;
      this.line.forEach((s, i) => { s.x = this.slotX(i); s.targetX = s.x; s.mode = 'idle'; s.path = []; });
    }
    // geometry
    get L_() { return this.L || 50; }
    maxShown() { return this.L_ >= 50 ? 5 : 4; }
    slotX(i) { const M = this.maxShown(); return i < M ? this.L_ - 9 - 8 * i : -12 - (i - M) * 9; }
    get B0() { return this.L + 11; }
    get B1() { return this.COLS - 1 - (this.L + 11) - 27; }
    fxAt(b) { return Math.round(lerp(this.B0, this.B1, b)); }
    pileSpot(k) { return [this.COLS - this.L + 1 + 12 * (k % 2), ST - 10 - 10 * Math.floor(k / 2)]; }

    // ---- souls (ported from "Souls on the Shore") ----
    goTo(s, x, delay = 0) {
      if (s.targetX === x && s.mode === 'path') return;
      s.targetX = x;
      if (s.mode === 'idle' && s.x === x) return;
      s.path = [{ t: 'walk', x, y: FEET }];
      if (s.mode !== 'path') s.delay = delay;
      s.mode = 'path';
    }
    reflow(stagger) {
      this.line.forEach((s, i) => {
        if (s.x == null) { s.x = this.slotX(i); s.targetX = s.x; return; }
        this.goTo(s, this.slotX(i), stagger ? 0.15 + Math.min(i, 5) * 0.28 : 0);
      });
    }
    reorder(order) { this.line.sort((a, b) => order.indexOf(a.f) - order.indexOf(b.f)); this.reflow(true); }
    sendAway(s) {
      s.targetX = null; s.cur = null;
      s.path = s.y !== FEET ? [{ t: 'hop', x: this.L - 3, y: FEET, h: 2, dur: 0.32 }, { t: 'walk', x: -12, y: FEET }] : [{ t: 'walk', x: -12, y: FEET }];
      if (s.mode !== 'path') s.delay = 0;
      s.mode = 'path'; s.onDone = () => { this.leaving = this.leaving.filter(o => o !== s); };
      this.leaving.push(s);
    }
    activeAt(list, tl) { return list && list.some(([st, g]) => tl >= st && tl < st + G[g].dur); }
    updSoul(s, dt, idx, n) {
      const T = this.T;
      if (s.cur && T >= s.cur.end) s.cur = null;
      if (s.mode === 'path') {
        if (s.cur) return;
        if (s.delay > 0) { s.delay -= dt; return; }
        let budget = dt;
        while (budget > 0 && s.path.length) {
          const seg = s.path[0];
          if (seg.t === 'walk') {
            const dx = seg.x - s.x, step = WALK * budget;
            if (dx) s.dir = Math.sign(dx);
            s.hop = false; s.y = seg.y;
            if (Math.abs(dx) <= step) { s.dist += Math.abs(dx); s.x = seg.x; budget -= Math.abs(dx) / WALK; s.path.shift(); }
            else { s.x += Math.sign(dx) * step; s.dist += step; budget = 0; }
          } else {
            if (seg.t0 == null) { seg.t0 = T - (dt - budget); seg.fx = s.x; seg.fy = s.y; }
            const k = clamp((T - seg.t0) / seg.dur, 0, 1);
            if (seg.x !== s.x) s.dir = Math.sign(seg.x - seg.fx) || s.dir;
            s.x = lerp(seg.fx, seg.x, k); s.y = lerp(seg.fy, seg.y, k) - seg.h * Math.sin(Math.PI * k); s.hop = k < 1;
            if (k >= 1) { s.y = seg.y; s.path.shift(); budget = Math.max(0, (T - seg.t0) - seg.dur); } else budget = 0;
          }
        }
        if (!s.path.length) {
          s.mode = 'idle'; s.ready = false; s.hop = false; s.dir = 1; s.ptl = T % LOOP;
          const f = s.onDone; s.onDone = null; f && f();
        }
        return;
      }
      if (idx < 0) return;
      const tl = T % LOOP, list = SCHED[n] && SCHED[n][idx];
      if (!s.ready && !this.activeAt(list, tl)) s.ready = true;
      if (s.ready && !s.cur && list) {
        for (const [st, g] of list) {
          const crossed = s.ptl <= tl ? (st > s.ptl && st <= tl) : (st > s.ptl || st <= tl);
          if (crossed) { const t0 = T - (((tl - st) % LOOP) + LOOP) % LOOP; s.cur = { g, t0, end: t0 + G[g].dur }; break; }
        }
      }
      s.ptl = tl;
    }
    soulFrame(s) {
      const T = this.T;
      const carrying = s === this.loader && this.state === 'loading';
      if (s.mode === 'path' && !s.cur && s.delay <= 0) {
        if (s.hop) return { f: F.hop, dx: 0 };
        const odd = Math.floor(s.dist / 2) % 2;
        if (carrying) return { f: odd ? F.carryW : F.carry, dx: 0 };
        return { f: odd ? F.walkB : F.walkA, dx: 0 };
      }
      if (s.cur) { let ms = (T - s.cur.t0) * 1000; for (const fr of G[s.cur.g]) { if (ms < fr[1]) return { f: F[fr[0]], dx: fr[2] || 0 }; ms -= fr[1]; } }
      return { f: carrying ? F.carry : F.rest, dx: 0 };
    }
    drawSoul(s, halo = true) {
      if (s.x == null || s.x < -10) return;
      const { f, dx } = this.soulFrame(s);
      const flip = s.dir < 0, X = Math.round(s.x) + dx, Y = Math.round(s.y);
      const cells = f.map(([x, y]) => [X + (flip ? 5 - x : x), Y + y]);
      if (halo) {
        for (const [x, y] of cells) for (let a = -1; a <= 1; a++) for (let b = -1; b <= 0; b++) if (y + b <= Y) this.px(x + a, y + b, 0);
        for (const [x, y] of cells) if (y < Y) { this.px(x - 1, y + 1, 0); this.px(x + 1, y + 1, 0); }
      }
      for (const [x, y] of cells) this.px(x, y);
      // the basket rides on its head while it walks down to the boat
      if (s === this.loader && this.state === 'loading') this.sprite(BASKET, X - 2 + (flip ? 0 : 0), Y - 21);
    }

    // ---- the ferry ----
    update(dt, now) {
      if (!this.COLS) return;
      this.T += dt; const T = this.T, sim = this.sim, files = sim.files;
      const paused = sim.phase === 'paused';
      let changed = false;
      for (const s of this.line.slice()) if (!files[s.f] || files[s.f].status === 'turned') { this.line.splice(this.line.indexOf(s), 1); this.sendAway(s); changed = true; }
      // tiny files can all land before he could row them over: past two, the souls
      // already delivered skip their trip so he never falls minutes behind the real transfer
      const across = this.line.filter(s => files[s.f] && files[s.f].status === 'done');
      if (across.length > 2) {
        for (const s of across.slice(2)) this.line.splice(this.line.indexOf(s), 1);
        this.pile = Math.min(4, this.pile + across.length - 2); changed = true;
      }
      if (changed) this.reflow(true);
      const M = this.maxShown(), n = Math.min(this.line.length, M);
      this.line.forEach((s, i) => this.updSoul(s, dt, i < M ? i : -1, n));
      this.leaving.slice().forEach(s => this.updSoul(s, dt, -1, 0));
      if (this.loader) this.updSoul(this.loader, dt, -1, 0);
      for (const k of this.flying) {
        k.t += dt / k.dur;
        if (k.t >= 1) { if (k.to === 'pile') { this.pile = Math.min(4, this.pile + 1); k.gone = true; } else if (k.t >= 1 + 1.4 / k.dur) k.gone = true; }
      }
      this.flying = this.flying.filter(k => !k.gone);
      if (this.state === 'failed' || paused) return;
      switch (this.state) {
        case 'dock': {
          const front = this.line[0];
          if (front && sim.phase === 'running' && (files[front.f].status === 'pass' || files[front.f].status === 'done')) {
            this.line.shift(); this.loader = front; front.targetX = null; front.cur = null;
            front.path = [{ t: 'walk', x: this.L - 3, y: FEET }, { t: 'hop', x: this.L + 4, y: DOCK_FEET, h: 2, dur: 0.32 }, { t: 'walk', x: this.L + 6, y: DOCK_FEET }];
            if (front.mode !== 'path') front.delay = 0;
            front.mode = 'path';
            front.onDone = () => { if (this.loader === front) { this.state = 'handing'; this.ht = 0; front.dir = 1; front.cur = { g: 'give', t0: this.T, end: this.T + G.give.dur }; } };
            this.state = 'loading'; this.reflow(true);
          } else if (!front && !this.loader) this.state = sim.phase === 'done' ? 'done' : 'moored';
          break;
        }
        case 'loading': case 'handing': {
          const s = this.loader;
          if (files[s.f].status === 'turned') { this.sendAway(s); this.loader = null; this.state = 'dock'; break; }
          if (this.state === 'handing') {
            this.ht += dt / HAND;
            if (this.ht >= 1) {
              this.carry = s.f; this.loader = null; this.sendAway(s);
              this.state = 'out'; this.dir = 1;
              const f = files[this.carry], p = f.done / f.size, r = sim.rate / f.size;
              this.gain = p >= 1 ? 99 : clamp(3.5 * r / Math.max(0.12, 0.5 - p), 0.5, 8);
            }
          }
          break;
        }
        case 'out': {
          const f = files[this.carry];
          if (f.status === 'turned') { this.state = 'cancelBack'; this.dir = -1; break; }
          const Tg = f.status === 'done' ? 1 : f.done / f.size;
          const r = sim.phase === 'running' ? sim.rate / f.size : 0;
          const v = Tg >= 1 ? VMAX : Math.min(VMAX, r + this.gain * Math.max(0, Tg - this.b));
          const nb = Math.min(Tg, this.b + v * dt);
          if (nb > this.b + 1e-7) this.lastMove = now;
          this.b = nb; this.speed = v;
          if (this.b >= 0.9999 && Tg >= 1) {
            this.b = 1; this.carry = null;
            const [tx, ty] = this.pileSpot(this.pile);
            this.flying.push({ to: 'pile', t: 0, dur: UNLOAD, x0: this.fxAt(1) + 3, y0: OY + 11, x1: tx, y1: ty, h: 7 });
            this.state = 'unload'; this.ut = 0;
          }
          break;
        }
        case 'unload': {
          this.ut += dt / (UNLOAD + 0.15);
          if (this.ut >= 1) { if (this.line.length || this.loader) { this.state = 'back'; this.dir = -1; } else this.state = 'done'; }
          break;
        }
        case 'back': case 'cancelBack': {
          this.b -= dt / BACK; this.lastMove = now; this.speed = 1 / BACK;
          if (this.b <= 0) {
            this.b = 0;
            if (this.carry != null) {
              // a turned-back basket is set down on the near dock and fades away
              const fx = this.fxAt(0);
              this.flying.push({ to: 'dock', t: 0, dur: 0.5, x0: fx + 27 - 3 - 10, y0: OY + 11, x1: this.L + 1, y1: WL - 12, h: 5 });
              this.carry = null;
            }
            this.dir = 1; this.state = 'dock';
          }
          break;
        }
        case 'done': if (this.line.length) { this.state = 'back'; this.dir = -1; } break;
        case 'moored': if (this.line.length) this.state = 'dock'; break;
      }
    }
    fail(now) { this.state = 'failed'; this.failAt = now; }

    px(x, y, v = 1) { x = Math.round(x); y = Math.round(y); if (x >= 0 && y >= 0 && x < this.COLS && y < ROWS) this.buf[y * this.COLS + x] = v; }
    sprite(list, ox, oy) { for (const [x, y] of list) this.px(ox + x, oy + y); }
    line2(x0, y0, x1, y1, fn) {
      x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
      const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1; let err = dx + dy;
      for (;;) { fn(x0, y0); if (x0 === x1 && y0 === y1) break; const e2 = 2 * err; if (e2 >= dy) { err += dy; x0 += sx; } if (e2 <= dx) { err += dx; y0 += sy; } }
    }

    draw(now) {
      if (!this.COLS || !this.cv.offsetParent) return;
      const { COLS, L } = this, sim = this.sim;
      const t = reduce ? 0 : now / 1000, paused = sim.phase === 'paused';
      this.buf.fill(0);
      // water
      const s0 = L + 8, s1 = COLS - L - 8, sw = s1 - s0;
      for (let x = s0; x < s1; x++) if (((x + Math.floor(t * 2)) % 9) < 2) this.px(x, WL);
      for (const w of this.waves) { const x0 = s0 + ((((w.x - t * w.v) % sw) + sw) % sw); for (let i = 0; i < w.len; i++) if (x0 + i < s1) this.px(x0 + i, WL + w.y); }
      // shores + docks
      for (let side = 0; side < 2; side++) {
        const X = (x) => side ? COLS - 1 - x : x;
        for (let x = 0; x <= L + 6; x++) {
          const top = x <= L ? ST : ST + (x - L);
          for (let y = top; y < ROWS; y++) this.px(X(x), y, (y > top + 1 && hash(X(x), y) % 7 === 0) ? 0 : 1);
          if (x < L && hash(X(x), 99) % 4 === 0) this.px(X(x), top - 1);
        }
        for (let x = L + 7; x <= L + 12; x++) for (let y = WL + (x - L - 6) * 2; y < ROWS; y++) this.px(X(x), y, hash(X(x), y) % 6 === 0 ? 0 : 1);
        for (let x = L + 3; x <= L + 10; x++) this.px(X(x), WL - 2);
        for (const x of [L + 4, L + 9]) for (let y = WL - 1; y <= WL + 2; y++) this.px(X(x), y);
      }
      this.sprite(TREE, 1, ST - 11);
      const c = COLS - 8, base = ST - 1;
      for (let x = c - 2; x <= c + 2; x++) { this.px(x, base); this.px(x, base - 9); }
      for (let y = base - 1; y >= base - 8; y--) { this.px(c - 1, y); this.px(c + 1, y); if (y % 2) this.px(c, y); }
      for (let x = c - 3; x <= c + 3; x++) this.px(x, base - 10);
      this.px(c - 3, base - 11); this.px(c + 3, base - 11);
      if (this.state === 'done') this.sprite(FLAME[Math.floor(t * 6) % 4], c - 1, base - 14);
      // delivered baskets pile up on the far shore; X marks where the next one goes
      for (let k = 0; k < this.pile; k++) { const [x, y] = this.pileSpot(k); this.sprite(BASKET, x, y); }
      if ((this.state === 'out' || this.state === 'handing') && this.pile < 2) { const [x] = this.pileSpot(this.pile); this.sprite(XMARK, x + 4, ST - 3); }

      // dotted route under the water: the whole batch, a tick between souls
      const ry = ROWS - 3, a = L + 8, b = COLS - L - 9;
      for (let x = a - 2; x <= b + 2; x++) for (let y = ry - 2; y <= ry + 2; y++) this.px(x, y, 0);
      const m = Math.round(a + sim.overall() * (b - a));
      for (let x = a; x <= b; x++) if (x <= m || ((x - a) % 4) < 2) this.px(x, ry);
      for (const q of sim.bounds()) { const xt = Math.round(a + q * (b - a)); this.px(xt, ry - 1); this.px(xt, ry + 1); }
      this.px(a, ry - 1); this.px(a, ry + 1);
      this.px(b - 1, ry - 1); this.px(b + 1, ry - 1); this.px(b - 1, ry + 1); this.px(b + 1, ry + 1);
      this.px(m, ry - 2); this.px(m, ry - 1); this.px(m, ry + 1);

      // souls: the ones walking away behind, the line back to front
      for (const s of this.leaving) this.drawSoul(s, false);
      for (let i = this.line.length - 1; i >= 0; i--) this.drawSoul(this.line[i]);

      // boat (same as the combined mockup: basket at the stern end, ferryman forward)
      const dir = this.dir, fx = this.fxAt(this.b);
      const bob = reduce || paused ? 0 : Math.floor(now / 760) % 2;
      const deck = OY + 20 + bob;
      const W = (lx) => dir > 0 ? fx + lx : fx + 27 - lx;
      const spriteL = (list, lx, oy) => { for (const [x, y] of list) this.px(dir > 0 ? fx + lx + x : fx + 27 - (lx + x), oy + y); };
      const moving = ['out', 'back', 'cancelBack'].includes(this.state) && now - this.lastMove < 250 && !paused;
      for (let x = Math.min(W(-1), W(28)); x <= Math.max(W(-1), W(28)); x++) this.px(x, WL, 0);
      if (moving && !reduce) { const k = Math.floor(now / 110) % 2; this.px(W(-2 - k), WL); this.px(W(-5 - k), WL); this.px(W(-8), WL + 1 - k); this.px(W(28), WL - 1 + k); }
      spriteL(HULL, 0, deck);
      for (const [x, y] of LANTERN) this.px(W(x), OY + y + bob);
      if (this.state === 'failed') this.px(W(27), OY + 15 + bob, 0); else this.px(W(27), OY + 15 + bob);
      if (this.carry != null) spriteL(BASKET, 3, OY + 11 + bob);

      // ferryman + pole
      const hx = W(17), hy = OY + 14 + bob;
      if (moving) {
        if (this.plant == null) { this.plant = hx - 3 * dir; this.strokeT = now; }
        const d = dir * (hx - this.plant);
        const strokeMs = STROKE / Math.max(1, (this.speed || 0) * 2.2);
        if (!this.recover && (d > 13 || d < 0 || now - this.strokeT > strokeMs)) this.recover = { from: this.plant, start: now };
        if (this.recover && now - this.recover.start >= RECOVER) { this.plant = hx - 3 * dir; this.recover = null; this.strokeT = now; }
      } else if (!this.recover) this.plant = null;
      const drawPole = (bx, by, tx, ty) => {
        const p = []; this.line2(bx, by, tx, ty, (x, y) => p.push([x, y]));
        for (const [x, y] of p) if (y < deck && dir * (x - hx) < -1) { this.px(x - 1, y, 0); this.px(x + 1, y, 0); }
        for (const [x, y] of p) if (y <= WL || y % 2 === 0) this.px(x, y);
      };
      let frame = MAN, pole;
      if (this.state === 'failed') {
        frame = SLUMP;
        const pl = hx - 4 * dir, ang = Math.atan2(hy - BED, hx - pl);
        pole = [hx - Math.cos(ang) * 5, hy - Math.sin(ang) * 5, hx + Math.cos(ang) * 3, hy + Math.sin(ang) * 3];
        const drift = this.failAt ? Math.min(30, (now - this.failAt) / 120) : 0;
        const sx = Math.round(W(-6) - dir * drift);
        for (let i = 0; i < 7; i++) this.px(sx + (dir > 0 ? i : -i), WL - 1);
      } else if (this.recover) {
        const k = clamp((now - this.recover.start) / RECOVER, 0, 1);
        const bx = lerp(this.recover.from, hx - 3 * dir, k), by = BED - 10 * Math.sin(Math.PI * k);
        const ang = Math.atan2(hy - by, hx - bx);
        pole = [bx, by, hx + Math.cos(ang) * 11, hy + Math.sin(ang) * 11];
      } else if (moving && this.plant != null) {
        const ang = Math.atan2(hy - BED, hx - this.plant);
        pole = [this.plant, BED, hx + Math.cos(ang) * 11, hy + Math.sin(ang) * 11];
        if (dir * (hx - this.plant) > 6 || now - this.strokeT > 300) frame = LEAN;
      } else pole = [hx - dir, BED, hx - dir, hy - 11];
      if (this.state === 'done') frame = Math.floor(now / 380) % 2 ? WAVE_A : WAVE_B;
      spriteL(frame, 17, OY + 8 + bob);
      drawPole(...pole);

      // the soul handing its basket over, and baskets in the air
      if (this.loader) this.drawSoul(this.loader, this.loader.x < L - 1);
      if (this.state === 'handing' && this.loader) {
        const k = clamp(this.ht, 0, 1), s = this.loader;
        const x = lerp(s.x + 3, this.fxAt(0) + 3, k), y = lerp(s.y - 21, OY + 11 + bob, k) - 5 * Math.sin(Math.PI * k);
        this.sprite(BASKET, x, y);
      }
      for (const k of this.flying) {
        const u = clamp(k.t, 0, 1);
        if (k.to === 'dock' && k.t > 1 && Math.floor(now / 120) % 2) continue;   // blinks out
        this.sprite(BASKET, lerp(k.x0, k.x1, u), lerp(k.y0, k.y1, u) - k.h * Math.sin(Math.PI * u));
      }

      // blit
      const dta = this.img.data, buf = this.buf;
      for (let i = 0; i < buf.length; i++) { const j = i * 4; if (buf[i]) { dta[j] = INK[0]; dta[j + 1] = INK[1]; dta[j + 2] = INK[2]; dta[j + 3] = 255; } else dta[j + 3] = 0; }
      this.octx.putImageData(this.img, 0, 0);
      this.ctx.clearRect(0, 0, this.cv.width, this.cv.height);
      this.ctx.imageSmoothingEnabled = false;
      this.ctx.drawImage(this.off, this.ox, 0, COLS * this.ps, ROWS * this.ps);
    }
  }
  const SOUL_ROWS = ['..###.','..####','..###.','..##..','.####.','######','#.##.#','#.##.#','..##..','.#..#.','.#..#.','.##.##'];
  return { Ferry, SOUL_ROWS };
})();
window.Ferryman = Ferry;
