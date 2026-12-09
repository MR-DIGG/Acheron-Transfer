/* Acheron Transfer: UI logic.
   Talks to acheron/app/server.py through the injected window.pywebview.api bridge.
   Plain vanilla JS, no build step, no external network.
   The ferryman animation lives in ferryman.js (window.Ferryman).
   Every file is a "soul": a crossing is a line of souls the ferryman carries one per trip. */

(function () {
  "use strict";

  /* ---------- helpers ---------- */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const val = bytes / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds <= 0) return "—";
    if (seconds < 60) return `${Math.ceil(seconds)}s`;
    const m = Math.floor(seconds / 60);
    return m < 60 ? `${m}m ${Math.round(seconds % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function formatClock(ts) {
    return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML.replace(/"/g, "&quot;");
  }

  function extOf(name) {
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || "");
    return m ? m[1].toUpperCase().slice(0, 4) : "FILE";
  }

  function dirOf(rel) {
    rel = String(rel || "").replace(/\\/g, "/");
    const k = rel.lastIndexOf("/");
    return k > 0 ? rel.slice(0, k) : "";
  }

  const ord = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th");
  const souls = (n) => `${n} ${n === 1 ? "soul" : "souls"}`;

  function shortId(fp) {
    if (!fp) return "";
    const parts = String(fp).trim().split(/\s+/);
    return parts.length > 1 ? parts.slice(0, 2).join(" ") : String(fp).slice(0, 9);
  }

  function showToast(message, type) {
    const el = document.createElement("div");
    el.className = "toast " + (type || "info");
    el.textContent = message;
    $("#toastStack").appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  const SOUL_SVG = (() => {
    let r = "";
    const rows = (window.Ferryman && window.Ferryman.SOUL_ROWS) || [];
    rows.forEach((row, y) => { for (let x = 0; x < row.length; x++) if (row[x] === "#") r += `<rect x="${x}" y="${y}" width="1.02" height="1.02"/>`; });
    return `<svg viewBox="0 0 6 12" aria-hidden="true" fill="#0d0905" shape-rendering="crispEdges">${r}</svg>`;
  })();

  function soulBase(f) {
    const d = dirOf(f.rel);
    return `${SOUL_SVG}<span class="ext">${escapeHtml(extOf(f.name))}</span>` +
      `<span class="nm" title="${escapeHtml(f.rel || f.name)}">${escapeHtml(f.name)}${d ? `<small>in ${escapeHtml(d)}</small>` : ""}</span>`;
  }

  /* ---------- API bridge ---------- */

  if (!(window.pywebview && window.pywebview.api)) {
    document.addEventListener("DOMContentLoaded", () => {
      showToast("Not connected to the Acheron Transfer program. Start it with AcheronTransfer.exe.", "error");
    });
  }
  const api = (window.pywebview && window.pywebview.api) || new Proxy({}, {
    get: () => async () => ({ ok: false, error: "backend not running" })
  });

  /* ---------- state ---------- */

  const S = {
    view: "connect",
    connectMode: "host",
    appState: null,       // last get_state()
    settings: null,       // working copy for the settings form
    savedSettings: null,  // last saved settings (for the side facts)
    lastEventId: 0,
    stagedFiles: [],      // [{path, name, size, rel}]
    lastSent: [],         // what the last "Send across" carried (restored if declined)
    incoming: null,       // pending incoming request
    reachability: null,
    history: []
  };

  const STATUS_LABELS = {
    idle: "Not connected",
    hosting: "Hosting, waiting",
    connecting: "Connecting…",
    connected: "Connected",
    transferring: "Transferring"
  };

  const CIPHER_LABELS = {
    "chacha20-poly1305": "ChaCha20-Poly1305",
    "aes-256-gcm": "AES-256-GCM"
  };

  const isLinked = (st) => !!st && (st.status === "connected" || st.status === "transferring");
  const peerName = (st) => {
    const p = st && st.peer;
    if (!p) return "";
    if (p.name && p.name !== "peer") return p.name;
    return shortId(p.fingerprint) || p.ip || "";
  };
  const farName = () => peerName(S.appState) || "Peer";

  /* ---------- drag to reorder (shared by the staging list and live crossings) ---------- */

  function dragRows(e, onDrop) {
    const row = e.target.closest(".soul.drag");
    if (!row || e.target.closest("button") || e.button > 0) return false;
    e.preventDefault();
    const rows = Array.from(row.parentElement.querySelectorAll(".soul.drag"));
    const from = rows.indexOf(row);
    const mids = rows.map((r) => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; });
    const h = row.getBoundingClientRect().height, y0 = e.clientY;
    let to = from, moved = false;
    row.classList.add("dragging"); document.body.classList.add("grabbing");
    rows.forEach((r) => r !== row && r.classList.add("shifting"));
    try { row.setPointerCapture(e.pointerId); } catch (_) { /* older engines */ }
    const move = (ev) => {
      const dy = ev.clientY - y0; if (Math.abs(dy) > 3) moved = true;
      row.style.transform = `translateY(${dy}px)`;
      const cy = mids[from] + dy; to = 0;
      mids.forEach((m, k) => { if (k !== from && m < cy) to++; });
      rows.forEach((r, k) => {
        if (r === row) return;
        let off = 0;
        if (from < to && k > from && k <= to) off = -h;
        if (from > to && k < from && k >= to) off = h;
        r.style.transform = off ? `translateY(${off}px)` : "";
      });
    };
    const up = () => {
      row.removeEventListener("pointermove", move); row.removeEventListener("pointerup", up); row.removeEventListener("pointercancel", up);
      document.body.classList.remove("grabbing");
      rows.forEach((r) => { r.style.transform = ""; r.classList.remove("dragging", "shifting"); });
      onDrop(row, moved && to !== from ? to : null);
    };
    row.addEventListener("pointermove", move); row.addEventListener("pointerup", up); row.addEventListener("pointercancel", up);
    return true;
  }

  /* ---------- one crossing: the river panel + the soul list ---------- */

  const PHASE = { pending: "pending", active: "running", paused: "paused", complete: "done",
                  cancelled: "cancelled", declined: "declined", error: "lost" };
  const ENDED = ["done", "cancelled", "declined", "lost"];
  const SHOW_WAIT = 60, SHOW_DONE = 40;

  class Crossing {
    constructor(host, kind) {
      this.kind = kind; this.host = host; this.verb = kind === "send" ? "Ferrying" : "Receiving";
      host.innerHTML = `
        <div class="crossing">
          <div class="crossing-head"><div><div class="h" data-head></div><div class="sub" data-sub></div></div><div class="pct"><span data-pct>0%</span><small>WHOLE BATCH</small></div></div>
          <div class="slot"><canvas aria-label="The ferryman carries each file across as a soul"></canvas><span class="pausedtag" data-ptag style="display:none">PAUSED</span></div>
          <div class="shore-names"><span data-left></span><span data-right></span></div>
          <div class="bar" data-bar><i></i></div>
          <div class="stats">
            <div><b data-souls>—</b><span>Souls delivered</span></div>
            <div><b data-moved>—</b><span>Moved</span></div>
            <div><b data-speed>—</b><span>Speed</span></div>
            <div><b data-eta>—</b><span>Time left</span></div>
          </div>
          <div class="controls" data-controls></div>
          <div class="confirm" data-confirm style="display:none"></div>
        </div>
        <div class="manifest" data-manifest></div>`;
      this.el = (s) => $(s, host);
      this.files = []; this.ff = []; this.order = []; this.phase = "idle"; this.rate = 0;
      this.id = null; this.sig = ""; this.dismissed = true; this.confirming = false; this.dragging = false;
      this.local = { order: null, orderUntil: 0, turned: {}, phase: null, phaseUntil: 0 };
      this.ferry = new window.Ferryman.Ferry($("canvas", host), this);
      host.addEventListener("click", (e) => this.onClick(e));
      host.addEventListener("pointerdown", (e) => {
        if (dragRows(e, (row, to) => { this.dragging = false; if (to == null) this.render(true); else this.moveWait(+row.dataset.w, to); })) this.dragging = true;
      });
      host.addEventListener("keydown", (e) => {
        const row = e.target.closest(".soul.drag");
        if (!row || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
        e.preventDefault();
        const w = this.waitList(), i = +row.dataset.w, k = w.indexOf(i);
        this.moveWait(i, clamp(k + (e.key === "ArrowUp" ? -1 : 1), 0, w.length - 1));
        const again = $(`.soul.drag[data-w="${i}"]`, host); if (again) again.focus();
      });
    }

    get active() { return this.id != null && !ENDED.includes(this.phase); }
    get visible() { return this.id != null && !this.dismissed; }

    /* feed one transfer_progress snapshot from the backend */
    ingest(snap) {
      const now = performance.now();
      const phase = PHASE[snap.status] || "running";
      const fresh = snap.transfer_id && (snap.transfer_id !== this.id ||
        (ENDED.includes(this.phase) && !ENDED.includes(phase)));
      if (fresh) {
        this.id = snap.transfer_id; this.dismissed = false; this.confirming = false;
        this.files = []; this.ff = []; this.order = []; this.sig = "";
        this.local = { order: null, orderUntil: 0, turned: {}, phase: null, phaseUntil: 0 };
        this.error = "";
      }
      const prevPhase = this.phase;
      this.snap = snap; this.snapAt = now;
      this.rate = snap.speed_bps || 0;
      this.saveDir = snap.save_dir || this.saveDir || "";
      if (snap.error) this.error = snap.error;
      this.resumed = !!snap.resumed;

      if (Array.isArray(snap.files)) {
        const had = this.files.length;
        if (fresh) {
          // a resumed crossing starts with the souls an earlier run already delivered
          this.preDone = new Set(snap.resumed ? snap.files.map((f, i) => f.status === "done" ? i : -1).filter((i) => i >= 0) : []);
        }
        const prev = this.files;
        this.files = snap.files.map((f, i) => {
          let status = f.status || "wait";
          const t = this.local.turned[i];
          if (t && now < t && status !== "done") status = "turned";
          const skipped = !!(this.preDone && this.preDone.has(i));
          const at = (prev[i] && prev[i].at) || (status === "done" && !skipped ? new Date() : null);
          return { name: f.name, size: f.size || 0, rel: f.rel || "", done: f.done || 0, status, at, skipped };
        });
        // line order: the soul in passage, then the waiting line as the sender has it, then the rest
        const waitSet = new Set(this.files.map((f, i) => f.status === "wait" ? i : -1).filter((i) => i >= 0));
        let line = (snap.order || []).filter((i) => waitSet.has(i));
        waitSet.forEach((i) => { if (!line.includes(i)) line.push(i); });
        if (this.local.order && now < this.local.orderUntil) {
          const lo = this.local.order.filter((i) => waitSet.has(i));
          line.forEach((i) => { if (!lo.includes(i)) lo.push(i); });
          line = lo;
        }
        const pass = this.files.map((f, i) => f.status === "pass" ? i : -1).filter((i) => i >= 0);
        const rest = this.files.map((f, i) => i).filter((i) => !pass.includes(i) && !waitSet.has(i));
        this.order = pass.concat(line, rest);
        this.ff = this.files.map((f) => ({
          size: Math.max(1, f.size),
          done: f.size > 0 ? f.done : (f.status === "done" ? 1 : 0),
          base: f.size > 0 ? f.done : (f.status === "done" ? 1 : 0),
          status: f.status
        }));
        if (fresh) {
          this.ferry.reset(this.order.filter((i) => this.files[i].status === "wait" || this.files[i].status === "pass"),
                           this.files.filter((f) => f.status === "done").length);
        } else {
          for (let i = had; i < this.files.length; i++) if (this.files[i].status === "wait" || this.files[i].status === "pass") this.ferry.addSoul(i);
          this.ferry.reorder(this.order);
        }
      }

      this.phase = phase;
      if (this.local.phase && now < this.local.phaseUntil && (phase === "running" || phase === "paused")) this.phase = this.local.phase;
      if (this.phase === "lost" && prevPhase !== "lost") this.ferry.fail(now);
      if (ENDED.includes(this.phase)) this.confirming = false;
      this.render(false);
    }

    markLost() {
      if (!this.active) return;
      this.phase = "lost"; this.ferry.fail(performance.now()); this.render(true);
    }

    current() { for (const i of this.order) if (this.files[i].status === "pass" || this.files[i].status === "wait") return i; return -1; }
    live() { return this.order.map((i) => this.ff[i]).filter((f) => f && f.status !== "turned"); }
    overall() {
      const l = this.live(), tot = l.reduce((a, f) => a + f.size, 0);
      return tot ? clamp(l.reduce((a, f) => a + f.done, 0) / tot, 0, 1) : 0;
    }
    bounds() {
      const l = this.live(), tot = l.reduce((a, f) => a + f.size, 0);
      let acc = 0; const o = [];
      if (!tot || l.length > 200) return o;
      l.slice(0, -1).forEach((f) => { acc += f.size; o.push(acc / tot); });
      return o;
    }
    countDone() { return this.files.filter((f) => f.status === "done").length; }
    waitList() { return this.order.filter((i) => this.files[i].status === "wait"); }

    /* between snapshots, let the file in passage keep moving at the measured speed */
    tick() {
      if (this.phase !== "running" || !this.snapAt) return;
      const ahead = Math.min(1.5, (performance.now() - this.snapAt) / 1000);
      this.ff.forEach((f) => {
        if (f.status === "pass") f.done = Math.min(f.size * 0.995, Math.max(f.base, f.base + this.rate * ahead));
      });
    }

    /* ---- actions ---- */
    async control(action, arg) {
      const res = await api.transfer_control(action, arg === undefined ? null : arg);
      if (res && res.ok === false && res.error) showToast(res.error, "error");
      return res;
    }
    moveWait(fileIdx, to) {
      const w = this.waitList().filter((i) => i !== fileIdx); w.splice(to, 0, fileIdx);
      let k = 0; this.order = this.order.map((i) => this.files[i].status === "wait" ? w[k++] : i);
      this.local.order = w; this.local.orderUntil = performance.now() + 2500;
      this.ferry.reorder(this.order); this.render(true);
      this.control("order", w);
    }
    turnBack(i) {
      const f = this.files[i]; if (!f || (f.status !== "wait" && f.status !== "pass")) return;
      f.status = "turned"; if (this.ff[i]) this.ff[i].status = "turned";
      this.local.turned[i] = performance.now() + 3000;
      this.render(true);
      this.control("skip", i);
    }
    setPhase(p, action) {
      this.phase = p; this.local.phase = p; this.local.phaseUntil = performance.now() + 1500;
      this.render(true); this.control(action);
    }
    onClick(e) {
      const b = e.target.closest("button[data-do]"); if (!b) return;
      const d = b.dataset.do, i = +b.dataset.i;
      if (d === "pause" && this.phase === "running") this.setPhase("paused", "pause");
      else if (d === "resume" && this.phase === "paused") this.setPhase("running", "resume");
      else if (d === "askCancel") { this.confirming = true; this.render(true); }
      else if (d === "keep") { this.confirming = false; this.render(true); }
      else if (d === "cancelAll") { this.confirming = false; this.render(true); this.control("cancel"); }
      else if (d === "turn") this.turnBack(i);
      else if (d === "add") addSouls(false);
      else if (d === "addFolder") addSouls(true);
      else if (d === "close") {
        this.dismissed = true;
        if (this.kind === "send" && this.phase === "declined" && !S.stagedFiles.length) S.stagedFiles = S.lastSent.slice();
        renderSend(); renderReceive();
      }
    }

    /* structural parts: rebuilt only when something changes, so buttons stay clickable */
    render(force) {
      if (this.dragging && !force) return;
      const sig = [this.phase, this.confirming, this.files.length, this.order.join(","), ...this.files.map((f) => f.status)].join("|");
      if (!force && sig === this.sig) return; this.sig = sig;
      const P = this.phase, done = this.countDone();
      const left = this.files.filter((f) => f.status === "wait" || f.status === "pass").length;
      const send = this.kind === "send";
      this.el("[data-left]").textContent = send ? "You" : farName();
      this.el("[data-right]").textContent = send ? farName() : "You";

      let c = "";
      if (P === "running") c = `<button class="btn" type="button" data-do="pause"><span class="ico">❚❚</span> Pause</button><button class="btn btn-danger" type="button" data-do="askCancel">Cancel all…</button><span class="hint">Pausing pauses both ends.</span>`;
      else if (P === "paused") c = `<button class="btn btn-primary" type="button" data-do="resume"><span class="ico">▶</span> Resume</button><button class="btn btn-danger" type="button" data-do="askCancel">Cancel all…</button><span class="hint">Nothing is lost while paused.</span>`;
      else if (P === "pending") c = send ? `<button class="btn btn-danger" type="button" data-do="cancelAll">Cancel</button><span class="hint">Waiting for the other person to accept.</span>` : "";
      else if (P === "lost") c = `<button class="btn" type="button" data-do="close">Close</button><span class="hint">${send ? "Kept as unfinished. When you reconnect you'll be offered to finish it." : "The part you have is kept, so it can be finished later."}</span>`;
      else if (P === "declined") c = `<button class="btn" type="button" data-do="close">Back to the shore</button><span class="hint">Nothing was sent.</span>`;
      else if (P === "done" || P === "cancelled") c = `<button class="btn" type="button" data-do="close">${send ? "Send more souls…" : "Close"}</button><span class="hint">Logged in the Soul Ledger.</span>`;
      this.el("[data-controls]").innerHTML = c;

      const cf = this.el("[data-confirm]");
      cf.style.display = this.confirming ? "" : "none";
      if (this.confirming) {
        cf.innerHTML = `<p><b>Turn back the ${souls(left)} not yet across?</b> The ${done} already delivered stay${done === 1 ? "s" : ""} on the far shore. The one in passage is dropped, nothing half-done is left behind.</p>
          <div class="row end"><button class="btn" type="button" data-do="keep">Keep ferrying</button><button class="btn btn-blood" type="button" data-do="cancelAll">Turn ${left === 1 ? "it" : "them"} back</button></div>`;
      }
      this.el("[data-ptag]").style.display = P === "paused" ? "" : "none";
      this.el("[data-head]").classList.toggle("lost", P === "lost");

      // the soul list, grouped by fate
      const groups = { pass: [], wait: [], done: [], turned: [] };
      this.order.forEach((i) => { const g = groups[this.files[i].status]; if (g) g.push(i); });
      const total = this.files.reduce((a, f) => a + f.size, 0);
      const canAct = P === "running" || P === "paused";
      const canAdd = send && (P === "running" || P === "paused" || P === "pending");
      let h = `<div class="manifest-top"><span class="h">${send ? "Souls on this crossing" : "Souls coming to you"}</span><span class="row"><span class="label">${souls(this.files.length).toUpperCase()} · ${formatBytes(total)}</span>` +
        (canAdd ? `<button class="btn btn-small" type="button" data-do="add" title="Pick more files to join the back of the line">+ Add souls…</button><button class="btn btn-small" type="button" data-do="addFolder" title="Pick a folder: every file inside it joins the line as its own soul">+ Folder…</button>` : "") +
        `</span></div>`;
      let first = true;
      const grp = (key, name, sub) => {
        const n = groups[key].length; if (!n) return "";
        const cls = first ? " first" : ""; first = false;
        return `<div class="grp-h g-${key}${cls}">${name.toUpperCase()} <span class="ct">${n}</span>${sub ? `<span class="gn">${sub}</span>` : ""}</div>`;
      };
      const row = (i, rank) => {
        const f = this.files[i], base = soulBase(f), sz = `<span class="sz">${formatBytes(f.size)}</span>`;
        if (f.status === "pass") {
          return `<div class="soul pass" data-row="${i}">${base}${sz}${canAct ? `<button class="btn btn-small turn" type="button" data-do="turn" data-i="${i}" title="Stop this file and go on to the next">Turn back</button>` : "<span></span>"}` +
            `<span></span><span></span><div class="prog"><span class="mini"><i data-mini style="width:${f.size ? (f.done / f.size * 100).toFixed(1) : 0}%"></i></span><span class="pt" data-pt></span></div></div>`;
        }
        if (f.status === "wait") {
          return canAct
            ? `<div class="soul wait drag" data-w="${i}" tabindex="0" title="Drag to change the order (or Alt + arrow keys)">${base}${sz}<button class="btn btn-small turn" type="button" data-do="turn" data-i="${i}" aria-label="Turn back ${escapeHtml(f.name)}">Turn back</button></div>`
            : `<div class="soul wait">${base}${sz}<span class="note">${ord(rank)} in line</span></div>`;
        }
        if (f.status === "done") return `<div class="soul done">${base}${sz}<span class="note">✓ ${f.skipped ? "already there, skipped" : f.at ? formatClock(f.at) : "delivered"}</span></div>`;
        return `<div class="soul turned">${base}${sz}<span class="note">turned back</span></div>`;
      };
      const more = (n, what) => n > 0 ? `<div class="more">and ${n} more ${what}</div>` : "";
      h += grp("pass", "In passage", P === "paused" ? "resting mid-river" : P === "lost" ? "stopped, kept for later" : "per-soul progress") + groups.pass.map((i) => row(i)).join("");
      h += grp("wait", "Awaiting the crossing", canAct ? "next in line first · drag to reorder" : "") +
        groups.wait.slice(0, SHOW_WAIT).map((i, k) => row(i, k + 1 + groups.pass.length)).join("") + more(groups.wait.length - SHOW_WAIT, "waiting");
      const doneList = groups.done.slice(-SHOW_DONE).reverse();
      h += grp("done", "Delivered", this.resumed ? "newest first · some were already there" : "newest first") + doneList.map((i) => row(i)).join("") + more(groups.done.length - doneList.length, "delivered");
      h += grp("turned", "Turned back") + groups.turned.slice(0, SHOW_WAIT).map((i) => row(i)).join("") + more(groups.turned.length - SHOW_WAIT, "turned back");
      this.el("[data-manifest]").innerHTML = h;
      this.paint();
    }

    /* cheap per-frame text and bars */
    paint() {
      const P = this.phase, i = this.current(), live = this.live(), done = this.countDone();
      const totLive = live.reduce((a, f) => a + f.size, 0), moved = live.reduce((a, f) => a + f.done, 0);
      // delivered souls come first in the count, so the one in passage is "soul N of M" after them
      const idxLive = i >= 0 ? live.filter((x) => x.status === "done").length + 1 : live.length;
      const f = i >= 0 ? this.files[i] : null, fd = i >= 0 ? this.ff[i] : null;
      const pctOf = () => fd ? Math.floor(fd.done / fd.size * 100) : 0;
      const turned = this.files.filter((x) => x.status === "turned").length;
      const send = this.kind === "send";
      const head = {
        pending: send ? "Waiting for them to accept…" : "Getting ready…",
        running: `${this.verb} soul ${idxLive} of ${live.length}`,
        paused: "Paused · the ferryman rests",
        lost: "Connection lost",
        done: send ? "Every soul is across" : "Every soul has arrived",
        cancelled: "Crossing called off",
        declined: "They declined the crossing",
        idle: ""
      }[P] || "";
      let sub = "";
      if (P === "running" || P === "paused") sub = f ? `${f.name} · ${pctOf()}% of this soul` : "";
      else if (P === "pending") sub = send ? `${souls(this.files.length)} ready to cross` : "";
      else if (P === "lost") sub = f ? `${f.name} stopped at ${pctOf()}%. Delivered souls are safe.` : "Delivered souls are safe.";
      else if (P === "cancelled") sub = `${done} delivered, ${turned} turned back`;
      else if (P === "done") sub = `${done} delivered${turned ? `, ${turned} turned back` : ""}${!send && this.saveDir ? ` · saved to ${this.saveDir}` : ""}`;
      this.el("[data-head]").textContent = head; this.el("[data-sub]").textContent = sub;
      const ov = totLive ? clamp(moved / totLive, 0, 1) : (P === "done" ? 1 : 0);
      this.el("[data-pct]").textContent = Math.floor(ov * 100) + "%";
      const bar = this.el("[data-bar]");
      bar.firstElementChild.style.width = (ov * 100).toFixed(2) + "%";
      const ticks = this.bounds().map((q) => `<b style="left:${(q * 100).toFixed(2)}%"></b>`).join("");
      if (bar.dataset.ticks !== ticks) { $$("b", bar).forEach((x) => x.remove()); bar.insertAdjacentHTML("beforeend", ticks); bar.dataset.ticks = ticks; }
      this.el("[data-souls]").textContent = `${done} of ${live.length}`;
      this.el("[data-moved]").textContent = `${formatBytes(moved)} / ${formatBytes(totLive)}`;
      this.el("[data-speed]").textContent = P === "running" ? `${formatBytes(this.rate)}/s` : P === "paused" ? "paused" : "—";
      this.el("[data-eta]").textContent = P === "running" ? formatEta(this.rate > 0 ? (totLive - moved) / this.rate : 0) : P === "done" ? "Done" : "—";
      const pr = $("[data-row]", this.host);
      if (pr) {
        const k = +pr.dataset.row, g = this.ff[k], gf = this.files[k];
        if (g && gf) {
          $("[data-mini]", pr).style.width = (g.done / g.size * 100).toFixed(1) + "%";
          $("[data-pt]", pr).textContent = `${Math.floor(g.done / g.size * 100)}% · ${formatBytes(Math.min(gf.size, g.done))} of ${formatBytes(gf.size)}`;
        }
      }
    }
  }

  const X = {};   // { send: Crossing, recv: Crossing }
  let calm = null;

  /* ---------- renderers ---------- */

  function renderStatus(state) {
    const linked = isLinked(state);
    $("#statusDot").className = "status-dot " + state.status;
    let label = STATUS_LABELS[state.status] || "Not connected";
    if (linked && state.cipher) label += " · " + (CIPHER_LABELS[state.cipher] || state.cipher).split("-")[0];
    $("#statusLabel").textContent = label;
    const btn = $("#disconnectBtn");
    btn.style.display = state.status === "idle" || !state.status ? "none" : "";
    $("#connDot").className = "status-dot " + state.status;
    $("#connOn").textContent = linked ? "Connected" : state.status === "hosting" ? "Hosting" : "Connecting…";
    $("#connOff").textContent = linked ? "Disconnect" : state.status === "hosting" ? "Stop hosting" : "Cancel";
    btn.title = linked ? "Click to disconnect" : "Click to stop";
    $("#selfId").textContent = state.local_fingerprint ? shortId(state.local_fingerprint) : "You";
    const far = linked ? peerName(state) : "";
    $("#farId").textContent = far || (linked ? "connected" : "nobody yet");
    $("#reqFrom").textContent = far ? `From ${far} · the far shore` : "From the far shore";
    $("#sideFar").textContent = far || "—";
    $("#sideCipher").textContent = linked ? (CIPHER_LABELS[state.cipher] || state.cipher || "—") : "—";
    const rp = $("#riverPath");
    rp.setAttribute("stroke", linked ? "#22170d" : "#977c55");
    rp.setAttribute("stroke-dasharray", linked ? "none" : "3 4");
  }

  function renderConnect(state) {
    const isHost = S.connectMode === "host";
    $("#modeHostBtn").classList.toggle("active", isHost);
    $("#modeHostBtn").setAttribute("aria-selected", String(isHost));
    $("#modeJoinBtn").classList.toggle("active", !isHost);
    $("#modeJoinBtn").setAttribute("aria-selected", String(!isHost));
    $("#hostPane").classList.toggle("hidden", !isHost);
    $("#joinPane").classList.toggle("hidden", isHost);

    const codeEl = $("#connectionCodeDisplay");
    const hasCode = !!state.connection_code && state.status !== "idle" && state.status !== "connecting";
    codeEl.classList.toggle("empty", !hasCode);
    const at = state.status === "hosting" ? 2 : (isLinked(state) && hasCode) ? 3 : 0;
    $$("#hostSteps li").forEach((li, i) => { li.className = i < at ? "done" : i === at ? "now" : ""; });
    $("#hostToggleBtn").classList.toggle("btn-primary", !hasCode);

    if (state.status === "hosting" && state.connection_code) {
      codeEl.textContent = state.connection_code;
      $("#waitingIndicator").style.display = "";
      $("#hostToggleBtn").textContent = "Stop Hosting";
    } else if (isLinked(state) && state.connection_code) {
      codeEl.textContent = state.connection_code;
      $("#waitingIndicator").style.display = "none";
      $("#hostToggleBtn").textContent = "Stop Hosting";
    } else {
      codeEl.textContent = "Click “Start Hosting” to get a code";
      $("#waitingIndicator").style.display = "none";
      $("#hostToggleBtn").textContent = "Start Hosting";
      if (state.status === "idle") S.reachability = null;
    }
    renderReachBanner();

    $("#infoFingerprint").textContent = state.local_fingerprint || "—";
    $("#infoPeer").textContent = (state.peer && (state.peer.ip || state.peer.fingerprint)) || "—";
    $("#infoCipher").textContent = isLinked(state) ? (CIPHER_LABELS[state.cipher] || state.cipher || "—") : "—";
    $("#infoSafety").textContent = (isLinked(state) && state.peer && state.peer.safety) || "—";
    renderLan();
  }

  /* ---------- On this network ---------- */

  function renderLan() {
    const st = S.appState || {};
    const L = S.lan || st.lan || {};
    const free = st.status === "idle" || st.status === "hosting";
    const self = $("#lanSelf");
    if (!L.running) self.textContent = "";
    else if (L.visible) self.textContent = `Others see this computer as ${L.name}`;
    else self.textContent = "This computer is hidden (Settings)";

    const reqBox = $("#lanRequest");
    const req = L.request || S.lanRequest;
    if (req) {
      reqBox.style.display = "";
      reqBox.innerHTML =
        `<div class="report warn"><span class="stamp">Knock</span><div>` +
        `<b>${escapeHtml(req.name)}</b> <span class="mono">(${escapeHtml(req.ip)})</span> wants to connect.<br>` +
        `Safety number <span class="safety">${escapeHtml(req.safety)}</span>. Their screen shows the same number; ` +
        `if it doesn't match, decline.` +
        `<div class="row end" style="margin-top:10px"><button class="btn" type="button" data-lan-answer="0">Decline</button>` +
        `<button class="btn btn-primary" type="button" data-lan-answer="1">Accept</button></div></div></div>`;
    } else {
      reqBox.style.display = "none";
      reqBox.innerHTML = "";
    }

    const list = $("#lanList");
    const hint = $("#lanHint");
    const peers = L.peers || [];
    if (!L.running || !L.available) {
      list.innerHTML = "";
      hint.textContent = L.running
        ? "The local network list couldn't start on this computer. Codes still work."
        : "Looking for other computers…";
      return;
    }
    const wait = S.lanWaiting;
    list.innerHTML = peers.map((p) => {
      const waiting = wait && wait.id === p.id;
      let right;
      if (waiting) {
        right = `<span class="note">Waiting for them to accept… safety number <span class="safety">${escapeHtml(wait.safety || "…")}</span></span>`;
      } else if (p.busy) {
        right = `<span class="note">busy</span>`;
      } else {
        right = `<button class="btn btn-small" type="button" data-lan-connect="${escapeHtml(p.id)}"${free && !wait ? "" : " disabled"}>Connect</button>`;
      }
      return `<div class="lan-row${p.busy ? " busy" : ""}"><span class="lamp"></span>` +
        `<div><div class="nm">${escapeHtml(p.name)}</div><div class="ip">${escapeHtml(p.ip)}</div></div>${right}</div>`;
    }).join("");
    hint.textContent = peers.length
      ? "Click Connect and the other person accepts on their screen. No code needed."
      : "No other computers found yet. Open Acheron Transfer on the other computer, on the same Wi-Fi or network. " +
        "Still nothing? Windows Firewall may be blocking it: allow Acheron Transfer on Private networks on both computers.";
  }

  async function refreshLan() {
    try { S.lan = await api.lan_peers(); } catch (e) { return; }
    if (S.view === "connect") renderLan();
  }

  function renderReachBanner() {
    const el = $("#reachBanner");
    const r = S.reachability;
    const active = S.appState &&
      ["hosting", "connected", "transferring"].includes(S.appState.status);
    if (!r || !active) { el.style.display = "none"; return; }
    el.style.display = "";
    const stamp = (word) => `<span class="stamp">${word}</span>`;
    const port = r.port || 47600;
    if (r.advertised) {
      el.className = "report good";
      el.innerHTML = stamp("Set") +
        `<div><b>Your code advertises ${escapeHtml(r.public_ip || "")}</b> (set by hand in Settings). ` +
        `The other person must be able to reach that address, for example both PCs on the same Tailscale network.</div>`;
    } else if (r.double_nat) {
      el.className = "report bad";
      const vpnHint = r.vpn_ip
        ? `<br><br><b>Good news: Tailscale is running on this PC (${escapeHtml(r.vpn_ip)}).</b> ` +
          `If the other person joins your Tailscale network, enter <span class="mono">${escapeHtml(r.vpn_ip)}</span> ` +
          `under Settings, Advertised address, save, and Start Hosting again.`
        : `<br><br><b>Plan B:</b> install the free Tailscale app on both PCs, join the same network, ` +
          `then enter your Tailscale IP (100.x.x.x) under Settings, Advertised address, and host again.`;
      el.innerHTML = stamp("Blocked") +
        `<div><b>Hosting from this network won't work.</b> Your internet provider shares one address ` +
        `between customers (CGNAT), so nobody outside can reach this PC.<br><br>` +
        `<b>Easiest:</b> have the <i>other person</i> click Start Hosting and paste <i>their</i> code ` +
        `under Join.` + vpnHint + `</div>`;
    } else if (r.upnp) {
      el.className = "report good";
      el.innerHTML = stamp("Clear") +
        `<div><b>Port ${port} opened automatically.</b> Your code should work. ` +
        `Send it to the other person and keep this window open.</div>`;
    } else {
      el.className = "report warn";
      el.innerHTML = stamp("Caution") +
        `<div><b>Your router didn't open the port automatically,</b> so the other person ` +
        `probably can't connect yet.<br><br>` +
        `<b>Easiest fix:</b> swap roles. The other person clicks Start Hosting and you ` +
        `paste <i>their</i> code under Join. Joining works through any router.<br><br>` +
        `<details><summary><b>Or forward port ${port} on your router</b> (steps)</summary>` +
        `<ol>` +
        `<li>Open your router's admin page, usually <span class="mono">http://192.168.1.1</span> or <span class="mono">http://192.168.0.1</span>.</li>` +
        `<li>Log in (the password is often printed on the router).</li>` +
        `<li>Find <b>Port Forwarding</b> (may be under Advanced, NAT, or Virtual Server).</li>` +
        `<li>Add a rule: protocol <b>TCP</b>, external port <b>${port}</b>, forwarded to this PC, internal port <b>${port}</b>.</li>` +
        `<li>Make sure Windows Firewall allowed Acheron Transfer.</li>` +
        `<li>Stop Hosting, Start Hosting again, and send the new code.</li>` +
        `</ol></details></div>`;
    }
  }

  /* ---------- Send: staging, the live crossing, the unfinished crossing ---------- */

  function renderStaged() {
    const list = $("#fileList");
    const has = S.stagedFiles.length > 0;
    const showStage = !(X.send && X.send.visible);
    $("#cargoEmpty").style.display = showStage && !has ? "" : "none";
    $("#cargoFull").style.display = showStage && has ? "" : "none";
    if (!has) { list.innerHTML = ""; return; }
    const shown = S.stagedFiles.slice(0, 150);
    list.innerHTML = `<div class="grp-h g-wait first">AWAITING THE CROSSING <span class="ct">${S.stagedFiles.length}</span><span class="gn">first in line crosses first · drag to reorder</span></div>` +
      shown.map((f, idx) =>
        `<div class="soul wait drag" data-s="${idx}" tabindex="0" title="Drag to change the order (or Alt + arrow keys)">${soulBase(f)}` +
        `<span class="sz">${formatBytes(f.size)}</span><button class="x" type="button" data-rm="${idx}" title="Take it off the shore" aria-label="Remove ${escapeHtml(f.name)}">&times;</button></div>`
      ).join("") +
      (S.stagedFiles.length > shown.length ? `<div class="more">and ${S.stagedFiles.length - shown.length} more</div>` : "");
    const total = S.stagedFiles.reduce((a, f) => a + (f.size || 0), 0);
    $("#fileTotal").innerHTML = `<span>${souls(S.stagedFiles.length)}</span><span class="mono">${formatBytes(total)} total</span>`;
  }

  function moveStaged(from, to) {
    const [f] = S.stagedFiles.splice(from, 1);
    S.stagedFiles.splice(to, 0, f);
    renderStaged();
  }

  function renderUnfinished() {
    const box = $("#sendUnfinished");
    const uf = S.appState && S.appState.unfinished;
    const busy = X.send && X.send.active;
    if (!uf || busy || (X.send && X.send.id === uf.transfer_id && X.send.visible)) { box.style.display = "none"; return; }
    box.style.display = "";
    const files = uf.files || [];
    const delivered = files.filter((f) => f.delivered).length;
    const missing = files.filter((f) => f.missing).length;
    const left = files.filter((f) => !f.delivered && !f.missing);
    $("#ufFrom").textContent = uf.time ? `Stopped at ${formatClock(uf.time * 1000)}` : "A crossing that never finished";
    $("#ufHead").textContent = "The last crossing didn't finish";
    let t = delivered
      ? `<b>${delivered} of ${souls(files.length)} ${delivered === 1 ? "was" : "were"} already delivered.</b> They won't be sent again. `
      : `<b>None of the ${souls(files.length)} had arrived yet.</b> `;
    if (left.length) t += `<b>${escapeHtml(left[0].name)}</b> carries on from where it stopped${left.length > 1 ? `, then ${souls(left.length - 1)} more` : ""}.`;
    if (missing) t += ` ${souls(missing)} can't be found on this PC any more and will be turned back.`;
    if (!isLinked(S.appState)) t += ` <i>Connect to the other person first to finish it.</i>`;
    $("#ufText").innerHTML = t;
    $("#ufAgainBtn").textContent = `Send all ${files.length - missing} again`;
  }

  function renderSend() {
    const c = X.send;
    $("#sendCrossing").style.display = c && c.visible ? "" : "none";
    renderUnfinished();
    renderStaged();
  }

  /* ---------- Receive ---------- */

  function renderReceive() {
    const pending = S.incoming && !S.incoming.resolved;
    const c = X.recv;
    const showRecv = !pending && c && c.visible;
    $("#rReq").style.display = pending ? "" : "none";
    $("#recvCrossing").style.display = showRecv ? "" : "none";
    $("#rNone").style.display = (pending || showRecv) ? "none" : "";

    if (pending) {
      const req = S.incoming;
      const delivered = new Set((req.delivered || []).map(Number));
      const partials = req.partials || {};
      const files = req.files || [];
      $("#reqLetter").classList.toggle("warn", !!req.resume);
      $("#acceptIncomingBtn").textContent = req.resume ? "Finish the crossing" : "Accept";
      if (req.resume) {
        $("#reqHead").textContent = "The other person wants to finish an earlier crossing";
        const firstPart = Object.keys(partials).map(Number).find((i) => files[i] && !delivered.has(i));
        let t = delivered.size ? `<b>${souls(delivered.size)} already reached you</b> and ${delivered.size === 1 ? "is" : "are"} skipped. ` : "";
        if (firstPart != null) {
          const f = files[firstPart], pct = f.size ? Math.floor(partials[firstPart] / f.size * 100) : 0;
          t += `<b>${escapeHtml(f.name)}</b> stopped ${pct}% across. The part you have is kept, so only the rest is sent.`;
        } else t += `The rest are sent from the start.`;
        $("#reqResumeText").innerHTML = t; $("#reqResumeText").style.display = "";
      } else {
        $("#reqHead").textContent = `The other person wants to send you ${souls(files.length)}`;
        $("#reqResumeText").style.display = "none";
      }
      const rows = files.map((f, i) => ({ f, i })).filter(({ i }) => !delivered.has(i));
      $("#reqFiles").innerHTML = rows.slice(0, 80).map(({ f }) =>
        `<div class="soul wait">${soulBase(f)}<span class="sz">${formatBytes(f.size)}</span><span></span></div>`).join("") +
        (rows.length > 80 ? `<div class="more">and ${rows.length - 80} more</div>` : "") +
        `<div class="total"><span>${souls(rows.length)}</span><span class="mono">${formatBytes(rows.reduce((a, r) => a + (r.f.size || 0), 0))}</span></div>`;
    }
    $("#receiveBadge").classList.toggle("show", !!pending);
  }

  /* ---------- History: the Soul Ledger ---------- */

  const FATES = {
    complete: ["ok", "Delivered"],
    partial: ["cx", "Turned back"],
    cancelled: ["cx", "Called off"],
    declined: ["no", "Declined"],
    unfinished: ["part", "Unfinished"],
    error: ["part", "Unfinished"]
  };

  function renderHistory() {
    const list = (S.history || []).slice().sort((a, b) => (b.time || 0) - (a.time || 0));
    const has = list.length > 0;
    $("#historyLedger").style.display = has ? "" : "none";
    $("#historyEmpty").style.display = has ? "none" : "";

    let delivered = 0, turned = 0, landed = 0;
    list.forEach((h) => {
      const count = h.file_count != null ? h.file_count : (h.files || []).length;
      delivered += h.delivered != null ? h.delivered : (h.status === "complete" ? count : 0);
      turned += h.turned || 0;
      landed += h.size || 0;
    });
    $("#tSouls").textContent = delivered;
    $("#tTurned").textContent = turned;
    $("#tCross").textContent = list.length;
    $("#tLanded").textContent = formatBytes(landed);
    if (!has) return;

    $("#historyTbody").innerHTML = list.map((h) => {
      const names = Array.isArray(h.files) ? h.files : [];
      const count = h.file_count != null ? h.file_count : names.length;
      const got = h.delivered != null ? h.delivered : (h.status === "complete" ? count : 0);
      const out = h.direction === "send";
      let label, note = "";
      if (got === count || h.status === "declined") label = count === 1 ? (names[0] || "1 soul") : souls(count);
      else label = `${got} of ${souls(count)}`;
      if (h.status === "declined") note = "declined by the other person";
      else if (h.turned) note = `${h.turned} turned back`;
      else if (h.status === "unfinished" || h.status === "error") note = "the link dropped or the app closed";
      if (h.resumed) note = (note ? note + ", " : "") + "finished an earlier crossing";
      const [cls, word] = FATES[h.status] || ["part", h.status || "—"];
      return `<tr>` +
        `<td class="mono">${escapeHtml(formatClock((h.time || 0) * 1000))}</td>` +
        `<td><span class="dir"><b>${out ? "→" : "←"}</b> ${out ? "Sent" : "Received"}</span></td>` +
        `<td class="nm files" title="${escapeHtml(names.slice(0, 30).join(", "))}">${escapeHtml(label)}${note ? `<small>${escapeHtml(note)}</small>` : ""}</td>` +
        `<td class="r mono">${formatBytes(h.size)}</td>` +
        `<td><span class="lstamp ${cls}">${escapeHtml(word)}</span></td>` +
        `</tr>`;
    }).join("");
    $("#historyFoot").innerHTML =
      `<span>${list.length} crossing${list.length === 1 ? "" : "s"}</span><span>Newest first</span>`;
  }

  function renderSideFacts(s) {
    if (!s) return;
    const onOff = (v) => v ? "On" : "Off";
    $("#sideVerify").textContent = onOff(s.verify_integrity);
    $("#sideVerify2").textContent = onOff(s.verify_integrity);
    $("#sideLimit").textContent = Number(s.bandwidth_limit_mbps) > 0 ? `${s.bandwidth_limit_mbps} Mbps` : "None";
    $("#sideAsk").textContent = onOff(s.require_confirmation);
    $("#sideAuto").textContent = onOff(s.auto_accept_paired);
    renderDest();
  }

  function renderSettingsForm(s) {
    $("#downloadDirDisplay").textContent = s.download_dir || "—";
    $("#downloadDirDisplay").title = s.download_dir || "";
    $("#startOnBootToggle").checked = !!s.start_on_boot;
    $("#notificationsToggle").checked = !!s.notifications;
    $("#upnpToggle").checked = !!s.upnp_enabled;
    $("#lanVisibleToggle").checked = s.lan_visible !== false;
    $("#manualPortInput").value = s.manual_port;
    $("#advertiseIpInput").value = s.advertise_ip || "";
    $("#requireConfirmToggle").checked = !!s.require_confirmation;
    $("#autoAcceptToggle").checked = !!s.auto_accept_paired;
    $("#cipherSelect").value = s.cipher;
    $("#verifyIntegrityToggle").checked = !!s.verify_integrity;
    $("#bandwidthInput").value = s.bandwidth_limit_mbps;
    $("#chunkSizeSelect").value = String(s.chunk_size_kb);
  }

  /* ---------- download folder ("Saving to" on Receive, same as the Settings one) ---------- */

  function savedDir() { return (S.savedSettings && S.savedSettings.download_dir) || ""; }

  function renderDest() {
    const inp = $("#destIn");
    if (document.activeElement !== inp) inp.value = savedDir();
    destDirty();
  }
  function destDirty() {
    const d = $("#destIn").value.trim() !== savedDir();
    $("#destSave").style.display = d ? "" : "none";
    $("#dest").classList.toggle("editing", d);
  }
  function applyDownloadDir(path) {
    if (S.savedSettings) S.savedSettings.download_dir = path;
    if (S.settings) S.settings.download_dir = path;
    $("#downloadDirDisplay").textContent = path || "—";
    $("#downloadDirDisplay").title = path || "";
    $("#destIn").value = path;
    destDirty();
  }
  async function saveDest() {
    const inp = $("#destIn"), v = inp.value.trim();
    if (!v) { inp.value = savedDir(); destDirty(); return; }
    if (v === savedDir()) { destDirty(); return; }
    const res = await api.set_download_dir(v);
    if (res && res.ok) { applyDownloadDir(res.path); inp.blur(); showToast("Folder changed. New souls will be saved there.", "success"); }
    else showToast((res && res.error) || "Couldn't use that folder.", "error");
  }

  /* ---------- actions ---------- */

  async function refreshState() {
    const state = await api.get_state();
    if (!state || typeof state !== "object" || state.ok === false) return state;
    S.appState = state;
    S.history = state.history || [];
    if (state.lan) S.lan = state.lan;
    if (state.status !== "connecting") S.lanWaiting = null;
    renderStatus(state);
    if (S.view === "connect") renderConnect(state);
    renderHistory();
    renderSend();
    $("#settingsFingerprint").textContent = state.local_fingerprint || "—";
    if (state.version) $("#versionTag").textContent = state.version;
    return state;
  }

  function setSaveBar(dirty) {
    $("#settingsSaveBar").classList.toggle("show", dirty);
    $("#settingsSaveMsg").textContent = dirty ? "You have unsaved changes" : "All changes saved";
  }

  async function loadSettings() {
    const s = await api.get_settings();
    if (!s || typeof s !== "object" || s.ok === false) return;
    S.settings = s;
    S.savedSettings = Object.assign({}, s);
    renderSettingsForm(S.settings);
    renderSideFacts(S.savedSettings);
    setSaveBar(false);
  }

  function markDirty() {
    setSaveBar(true);
  }

  async function respondIncoming(accept) {
    if (!S.incoming) return;
    await api.respond_incoming(S.incoming.id, accept);
    S.incoming.resolved = true;
    if (!accept) showToast("Declined. Nothing was received.");
    renderReceive();
  }

  function switchView(name) {
    S.view = name;
    $$(".tab").forEach((el) => el.classList.toggle("active", el.dataset.view === name));
    $$(".view").forEach((el) => el.classList.toggle("active", el.id === "view-" + name));
    if (name === "connect" && S.appState) renderConnect(S.appState);
    if (name === "settings") loadSettings();
    if (name === "history") renderHistory();
    if (name === "receive") renderReceive();
    if (name === "send") renderSend();
    Object.values(X).forEach((c) => c.ferry.fit());
    if (calm) calm.fit();
  }

  async function pick(folder) {
    const res = folder ? await api.browse_folder() : await api.browse_files();
    const list = (res && res.paths) || [];
    return {
      folder: (res && res.folder) || "",
      files: list.map((p) => ({
        path: p.path || p, name: p.name || String(p).split(/[\\/]/).pop(), size: p.size || 0, rel: p.rel || ""
      }))
    };
  }

  async function stageSouls(folder) {
    const got = await pick(folder);
    if (!got.files.length) { if (folder && got.folder) showToast(`${got.folder} has no files inside.`); return; }
    S.stagedFiles.push(...got.files);
    if (folder) showToast(`${got.folder}: ${got.files.length} files counted, ${souls(got.files.length)} join the line.`, "success");
    renderStaged();
  }

  // add more souls to the crossing that is already under way: they join the back of the line
  async function addSouls(folder) {
    const got = await pick(folder);
    if (!got.files.length) { if (folder && got.folder) showToast(`${got.folder} has no files inside.`); return; }
    const res = await api.send_files(got.files.map((f) => ({ path: f.path, rel: f.rel })));
    if (!res || !res.ok) { showToast((res && res.error) || "Couldn't add them.", "error"); return; }
    if (folder) showToast(`${got.folder}: ${got.files.length} files counted, ${souls(got.files.length)} join the line.`, "success");
    else showToast(got.files.length === 1 ? `${got.files[0].name} waits at the back of the line.` : `${souls(got.files.length)} wait at the back of the line.`, "success");
  }

  async function sendStaged() {
    if (!S.stagedFiles.length) return;
    if (!isLinked(S.appState)) {
      showToast("Connect to the other computer first.", "error");
      return;
    }
    const res = await api.send_files(S.stagedFiles.map((f) => ({ path: f.path, rel: f.rel || "" })));
    if (!res || !res.ok) {
      showToast((res && res.error) || "Could not start the transfer.", "error");
      return;
    }
    S.lastSent = S.stagedFiles.slice();
    S.stagedFiles = [];
    renderSend();
  }

  /* ---------- wiring ---------- */

  function wire() {
    $$(".tab").forEach((btn) =>
      btn.addEventListener("click", () => switchView(btn.dataset.view)));

    $("#disconnectBtn").addEventListener("click", async () => {
      const linked = isLinked(S.appState);
      if (S.appState && S.appState.status === "hosting") await api.stop_hosting();
      else await api.disconnect();
      showToast(linked ? "Disconnected." : "Stopped.");
      await refreshState();
    });

    $("#modeHostBtn").addEventListener("click", () => {
      S.connectMode = "host"; renderConnect(S.appState || {});
    });
    $("#modeJoinBtn").addEventListener("click", () => {
      S.connectMode = "join"; renderConnect(S.appState || {});
    });

    $("#hostToggleBtn").addEventListener("click", async () => {
      if (S.appState && S.appState.status !== "idle") {
        await api.stop_hosting();
        showToast("Hosting stopped.");
      } else {
        const res = await api.start_hosting();
        if (res && res.ok) showToast("Hosting started.", "success");
        else if (res && res.error) showToast(res.error, "error");
      }
      await refreshState();
    });

    $("#copyCodeBtn").addEventListener("click", async () => {
      const code = (S.appState && S.appState.connection_code) || "";
      if (!code) { showToast("Start hosting first to get a code.", "error"); return; }
      try {
        await navigator.clipboard.writeText(code);
        showToast("Code copied.", "success");
      } catch (e) {
        showToast("Copy failed. Select the code and copy it by hand.", "error");
      }
    });

    $("#joinBtn").addEventListener("click", async () => {
      const code = $("#joinCodeInput").value.trim();
      if (!code) { showToast("Paste a connection code first.", "error"); return; }
      const res = await api.join(code);
      if (!res || !res.ok) {
        showToast((res && res.error) || "Could not connect.", "error");
        return;
      }
      $("#joinStatus").style.display = "";
      $("#joinStatus").textContent = "Reaching the far shore…";
      await refreshState();
    });
    $("#joinCodeInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("#joinBtn").click();
    });

    /* on this network */
    $("#lanBox").addEventListener("click", async (e) => {
      const go = e.target.closest("[data-lan-connect]");
      if (go && !go.disabled) {
        const id = go.dataset.lanConnect;
        const peer = ((S.lan && S.lan.peers) || []).find((p) => p.id === id);
        S.lanWaiting = { id, name: peer ? peer.name : "", safety: "" };
        renderLan();
        const res = await api.lan_connect(id);
        if (!res || !res.ok) {
          S.lanWaiting = null;
          renderLan();
          showToast((res && res.error) || "Could not connect.", "error");
        }
        await refreshState();
        return;
      }
      const ans = e.target.closest("[data-lan-answer]");
      if (ans) {
        const accept = ans.dataset.lanAnswer === "1";
        S.lanRequest = null;
        if (S.lan) S.lan.request = null;
        await api.respond_lan(accept);
        if (!accept) showToast("Declined.");
        renderLan();
      }
    });

    /* send: staging */
    $("#browseBtn").addEventListener("click", () => stageSouls(false));
    $("#browseFolderBtn").addEventListener("click", () => stageSouls(true));
    $("#browseMoreBtn").addEventListener("click", () => stageSouls(false));
    $("#browseMoreFolderBtn").addEventListener("click", () => stageSouls(true));
    $("#fileList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-rm]");
      if (!btn) return;
      S.stagedFiles.splice(Number(btn.dataset.rm), 1);
      renderStaged();
    });
    $("#fileList").addEventListener("pointerdown", (e) => {
      dragRows(e, (row, to) => { if (to == null) return; moveStaged(+row.dataset.s, to); });
    });
    $("#fileList").addEventListener("keydown", (e) => {
      const row = e.target.closest(".soul.drag");
      if (!row || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      e.preventDefault();
      const i = +row.dataset.s, to = clamp(i + (e.key === "ArrowUp" ? -1 : 1), 0, S.stagedFiles.length - 1);
      moveStaged(i, to);
      const again = $(`.soul.drag[data-s="${to}"]`); if (again) again.focus();
    });
    $("#clearFilesBtn").addEventListener("click", () => {
      S.stagedFiles = [];
      renderStaged();
    });
    $("#sendFilesBtn").addEventListener("click", sendStaged);

    /* send: the unfinished crossing */
    $("#ufFinishBtn").addEventListener("click", async () => {
      const res = await api.finish_unfinished();
      if (!res || !res.ok) { showToast((res && res.error) || "Couldn't finish it yet.", "error"); return; }
      showToast("Finishing the crossing. Delivered souls are skipped.", "success");
      await refreshState();
    });
    $("#ufAgainBtn").addEventListener("click", async () => {
      const uf = S.appState && S.appState.unfinished;
      if (!uf) return;
      const files = (uf.files || []).filter((f) => !f.missing && f.path)
        .map((f) => ({ path: f.path, name: f.name, size: f.size, rel: f.rel || "" }));
      await api.forget_unfinished();
      S.stagedFiles = files.concat(S.stagedFiles);
      await refreshState();
      if (isLinked(S.appState)) await sendStaged();
      else showToast("Back on the shore. Connect, then press Send across.");
    });
    $("#ufForgetBtn").addEventListener("click", async () => {
      await api.forget_unfinished();
      showToast("Forgotten. Any half-sent piece on the other side is deleted.");
      await refreshState();
    });

    /* receive */
    $("#acceptIncomingBtn").addEventListener("click", () => respondIncoming(true));
    $("#declineIncomingBtn").addEventListener("click", () => respondIncoming(false));
    const destIn = $("#destIn");
    destIn.addEventListener("input", destDirty);
    destIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") saveDest();
      if (e.key === "Escape") { destIn.value = savedDir(); destDirty(); destIn.blur(); }
    });
    $("#destSave").addEventListener("mousedown", (e) => e.preventDefault());
    $("#destSave").addEventListener("click", saveDest);
    $("#destBrowse").addEventListener("click", async () => {
      const res = await api.browse_download_dir();
      if (res && res.path && res.path !== savedDir()) {
        applyDownloadDir(res.path);
        showToast("Folder changed. New souls will be saved there.", "success");
      }
    });

    /* settings */
    const fields = [
      ["startOnBootToggle", "start_on_boot", "checked"],
      ["notificationsToggle", "notifications", "checked"],
      ["upnpToggle", "upnp_enabled", "checked"],
      ["lanVisibleToggle", "lan_visible", "checked"],
      ["manualPortInput", "manual_port", "value", Number],
      ["advertiseIpInput", "advertise_ip", "value"],
      ["requireConfirmToggle", "require_confirmation", "checked"],
      ["autoAcceptToggle", "auto_accept_paired", "checked"],
      ["cipherSelect", "cipher", "value"],
      ["verifyIntegrityToggle", "verify_integrity", "checked"],
      ["bandwidthInput", "bandwidth_limit_mbps", "value", Number],
      ["chunkSizeSelect", "chunk_size_kb", "value", Number]
    ];
    fields.forEach(([id, key, prop, cast]) => {
      document.getElementById(id).addEventListener("change", (e) => {
        if (!S.settings) return;
        let val = prop === "checked" ? e.target.checked : e.target.value;
        if (cast) val = cast(val);
        S.settings[key] = val;
        if (key === "notifications" && val) requestNotifyPermission();
        markDirty();
      });
    });

    $("#browseDownloadDirBtn").addEventListener("click", async () => {
      // the picker saves the folder straight away (same setting as "Saving to" on Receive)
      const res = await api.browse_download_dir();
      if (res && res.path) applyDownloadDir(res.path);
    });

    $("#regenKeysBtn").addEventListener("click", async () => {
      if (!confirm("Regenerate identity keys? Peers who trusted your old fingerprint will need to re-verify.")) return;
      const res = await api.regenerate_identity();
      if (res && res.ok) {
        showToast("Identity keys regenerated.", "success");
        await refreshState();
      }
    });

    $("#exportNodeBtn").addEventListener("click", async () => {
      const btn = $("#exportNodeBtn");
      btn.disabled = true;
      btn.textContent = "Building…";
      const res = await api.export_node();
      btn.disabled = false;
      btn.textContent = "Create zip";
      if (res && res.ok) showToast("Zip created: " + res.path, "success");
      else showToast((res && res.error) || "Could not create the zip.", "error");
    });

    $("#settingsSaveBtn").addEventListener("click", async () => {
      const res = await api.save_settings(S.settings);
      if (res && res.ok) {
        S.savedSettings = Object.assign({}, S.settings);
        renderSideFacts(S.savedSettings);
        setSaveBar(false);
        showToast("Settings saved.", "success");
        await refreshState();
      }
    });

    $("#settingsRevertBtn").addEventListener("click", async () => {
      await loadSettings();
      showToast("Changes reverted.");
    });
  }

  /* ---------- notifications ---------- */

  function requestNotifyPermission() {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission();
    }
  }

  function notify(title, body) {
    if (!S.settings || !S.settings.notifications) return;
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    if (!document.hidden && document.hasFocus && document.hasFocus()) return;
    try { new Notification(title, { body }); } catch (e) { /* ignore */ }
  }

  /* ---------- backend events ---------- */

  function crossingEvent(d) {
    const key = d.direction === "send" ? "send" : "recv";
    const c = X[key];
    const before = c.id === d.transfer_id ? c.phase : null;
    c.ingest(d);
    const now = c.phase;
    if (now !== before) {
      const n = c.countDone();
      if (now === "done") {
        const msg = key === "send" ? `All across. ${souls(n)} delivered to the far shore.` : `All arrived. ${souls(n)} landed in your folder.`;
        showToast(msg, "success");
        notify("Acheron Transfer", msg);
      } else if (now === "cancelled") {
        showToast(`Called off. ${souls(n)} delivered, the rest turned back.`);
      } else if (now === "declined") {
        showToast("The other person declined the crossing.");
      } else if (now === "lost" && before) {
        showToast("Connection lost. Delivered souls are safe, and you can finish the rest later.", "error");
      }
      if (now === "pending" || now === "running") {
        if (key === "recv" && S.view !== "receive" && !before) showToast("Souls are on their way. Open the Receive tab.");
      }
    }
    if (key === "send") renderSend(); else renderReceive();
  }

  function handleEvent(evt) {
    const d = evt.data || {};
    switch (evt.type) {
      case "status":
        refreshState();
        if (d.status === "connected") {
          S.lanWaiting = null;
          $("#joinStatus").style.display = "none";
          showToast("Connected. Encrypted link ready.", "success");
        }
        break;
      case "hosting_ready":
        S.reachability = d;
        refreshState();
        break;
      case "handshake_step":
        $("#joinStatus").style.display = "";
        $("#joinStatus").textContent = "Reaching the far shore… (" + (d.step || "") + ")";
        break;
      case "connect_failed":
        S.lanWaiting = null;
        $("#joinStatus").style.display = "none";
        showToast(d.error || "Connection failed.", "error");
        refreshState();
        break;
      case "disconnected":
        showToast("The other computer disconnected.");
        if (S.incoming) S.incoming.resolved = true;
        X.send.markLost(); X.recv.markLost();
        renderSend(); renderReceive();
        refreshState();
        break;
      case "transfer_progress":
        crossingEvent(d);
        break;
      case "lan_request":
        S.lanRequest = d;
        if (S.lan) S.lan.request = d;
        showToast(`${d.name || "A computer on your network"} wants to connect. Accept on the Connect tab.`);
        notify("Acheron Transfer", `${d.name || "A computer on your network"} wants to connect.`);
        if (S.view !== "send" && S.view !== "receive") switchView("connect");
        renderLan();
        break;
      case "lan_request_closed":
        S.lanRequest = null;
        if (S.lan) S.lan.request = null;
        renderLan();
        break;
      case "lan_waiting":
        if (S.lanWaiting) S.lanWaiting.safety = d.safety || "";
        else S.lanWaiting = { id: "", name: d.name, safety: d.safety || "" };
        renderLan();
        break;
      case "incoming_refused":
        showToast(d.error || "Couldn't receive that crossing.", "error");
        break;
      case "incoming_request":
        if (d.auto) {
          showToast(d.resume ? "Finishing an earlier crossing automatically." : "Incoming souls accepted automatically.");
          break;
        }
        S.incoming = {
          id: d.transfer_id, files: d.files || [], total: d.total || 0, resolved: false,
          resume: !!d.resume, delivered: d.delivered || [], partials: d.partials || {}
        };
        showToast(d.resume ? "The other person wants to finish an earlier crossing." : "Incoming souls. Open the Receive tab.");
        notify("Acheron Transfer", "Incoming file transfer.");
        renderReceive();
        break;
      case "unfinished":
        refreshState();
        break;
      case "history_update":
        refreshState();
        break;
      case "log":
        break;
    }
  }

  async function pollOnce() {
    try {
      const res = await api.poll_events(S.lastEventId);
      if (!res || !res.events) return;
      S.lastEventId = res.last;
      res.events.forEach(handleEvent);
    } catch (e) { /* transient */ }
  }

  /* ---------- animation ---------- */

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    Object.values(X).forEach((c) => {
      c.tick();
      c.ferry.update(dt, now);
      c.render(false);
      if (c.visible && c.host.offsetParent) { c.paint(); c.ferry.draw(now); }
    });
    if (calm && $("#rNone").offsetParent) { calm.update(dt, now); calm.draw(now); }
    requestAnimationFrame(frame);
  }

  function drawShoreSoul() {
    const c = $("#shoreSoul"); if (!c || !window.Ferryman) return;
    const x = c.getContext("2d"); x.fillStyle = "#0d0905";
    window.Ferryman.SOUL_ROWS.forEach((row, y) => { for (let i = 0; i < row.length; i++) if (row[i] === "#") x.fillRect(i, y, 1, 1); });
  }

  /* ---------- start ---------- */

  async function bootstrap() {
    X.send = new Crossing($("#sendCrossing"), "send");
    X.recv = new Crossing($("#recvCrossing"), "recv");
    calm = new window.Ferryman.Ferry($("#calmFerry"), { files: [], phase: "idle", rate: 0, overall: () => 0, bounds: () => [] });
    wire();
    drawShoreSoul();
    renderStaged();
    const st = await refreshState();
    // a crossing already under way when the window opened
    if (st && st.transfer) {
      ["send", "recv"].forEach((k) => {
        const snap = st.transfer[k];
        if (snap && snap.transfer_id) { X[k].ingest(snap); if (ENDED.includes(X[k].phase)) X[k].dismissed = true; }
      });
      renderSend();
    }
    await loadSettings();
    renderReceive();
    setInterval(pollOnce, 400);
    pollOnce();
    setInterval(refreshLan, 2000);
    refreshLan();
    requestAnimationFrame(frame);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
