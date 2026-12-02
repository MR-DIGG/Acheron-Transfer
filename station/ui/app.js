/* Acheron Transfer: UI logic.
   Talks to station/main.py through the injected window.pywebview.api bridge.
   Plain vanilla JS, no build step, no external network.
   The ferryman animation lives in ferryman.js (window.Ferryman). */

(function () {
  "use strict";

  /* ---------- helpers ---------- */

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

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

  function formatTime(ts) {
    return new Date(ts).toLocaleString(undefined, {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
    });
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML;
  }

  function extOf(name) {
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || "");
    return m ? m[1].toUpperCase() : "FILE";
  }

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
    setTimeout(() => el.remove(), 4000);
  }

  /* ---------- API bridge ---------- */

  if (!(window.pywebview && window.pywebview.api)) {
    document.addEventListener("DOMContentLoaded", () => {
      showToast("Not connected to the Acheron Transfer program. Start it with AcheronTransfer.exe or run_station.bat.", "error");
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
    stagedFiles: [],      // [{path, name, size}]
    incoming: null,       // pending incoming request
    activeRecv: null,     // latest recv transfer_progress
    lastSend: null,       // latest send transfer_progress
    lastSavedDir: "",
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
    return shortId(p.fingerprint) || p.ip || "";
  };

  /* ---------- ferryman ---------- */

  const F = {};   // { send: {ferry, ...}, recv: {...} }

  function nice(v) {
    const e = Math.pow(10, Math.floor(Math.log10(v))), f = v / e;
    return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * e;
  }

  function scaleUI(prefix, info) {
    if (!info || !isFinite(info.bytesPerPx) || info.bytesPerPx <= 0) return;
    const bpcss = info.bytesPerPx / info.cssPx;
    const v = nice(bpcss * 110);
    $("#" + prefix + "Ruler").style.width = Math.max(12, Math.round(v / bpcss)) + "px";
    $("#" + prefix + "RulerText").textContent = "= " + formatBytes(v);
    const zoom = info.maxCssPx / info.cssPx;
    $("#" + prefix + "Zoom").textContent = zoom <= 1.01 ? "Close up"
      : "Drawn " + (zoom < 10 ? (Math.round(zoom * 10) / 10) : Math.round(zoom)) + "× further away";
  }

  function makeFerry(key, canvasId, prefix) {
    if (!window.Ferryman) return null;
    try {
      const ferry = new window.Ferryman.Ferry($(canvasId), { onScale: (info) => scaleUI(prefix, info) });
      F[key] = { ferry, id: null, plannedRate: 0, plannedAt: 0, start: 0 };
      return F[key];
    } catch (e) { return null; }
  }

  // Feed one progress update into a ferry. The river width is planned from
  // total size / speed, re-planned only when the real speed drifts far off.
  function feedFerry(key, p) {
    const f = F[key];
    if (!f) return;
    const now = performance.now();
    const newTransfer = p.transfer_id && p.transfer_id !== f.id;
    if (newTransfer) {
      f.id = p.transfer_id; f.plannedRate = 0; f.plannedAt = 0; f.start = now;
      f.ferry.jump(0);
      f.ferry.setState("crossing");
    }
    const total = p.total_bytes || 0;
    const rate = p.speed_bps || 0;
    if (total > 0 && rate > 0 && p.status === "active") {
      const off = f.plannedRate ? rate / f.plannedRate : 0;
      const settled = now - f.start > 1500;
      if ((!f.plannedRate && settled) || (f.plannedRate && (off > 2 || off < 0.5) && now - f.plannedAt > 5000)) {
        f.ferry.plan(total, rate); f.plannedRate = rate; f.plannedAt = now;
      } else if (!f.plannedRate) {
        f.ferry.plan(total, rate);   // first guess; refined once the speed settles
      }
    }
    if (p.percent != null) f.ferry.setProgress(Math.max(0, Math.min(1, p.percent / 100)));
    if (p.status === "complete") f.ferry.setState("done");
    else if (p.status === "error") f.ferry.setState("failed");
    else f.ferry.setState("crossing");
  }

  function headWord(key, status) {
    if (status === "complete") return key === "send" ? "Delivered" : "Received";
    if (status === "error") return "Connection lost";
    if (status === "pending") return key === "send" ? "Waiting for them to accept…" : "Getting ready…";
    return key === "send" ? "Sending…" : "Receiving…";
  }

  function paintCrossing(key, prefix, p) {
    const pct = Math.round(p.percent || 0);
    const st = p.status || "active";
    $("#" + prefix + "Head").textContent = headWord(key, st);
    $("#" + prefix + "Head").classList.toggle("lost", st === "error");
    if (p.percent != null) {
      $("#" + prefix + (key === "send" ? "ProgressPct" : "Pct")).textContent = pct + "%";
      $("#" + prefix + "Bar").style.width = pct + "%";
    }
    if (p.total_bytes != null) $("#" + prefix + "Moved").textContent = `${formatBytes(p.moved_bytes || 0)} / ${formatBytes(p.total_bytes)}`;
    $("#" + prefix + "Speed").textContent = st === "active" ? `${formatBytes(p.speed_bps || 0)}/s` : "—";
    $("#" + prefix + "Eta").textContent = st === "complete" ? "Done" : st === "active" ? formatEta(p.eta_seconds) : "—";
    feedFerry(key, p);
  }

  function drawCrate() {
    const c = $("#crate"); if (!c) return;
    const x = c.getContext("2d"); x.fillStyle = "#0d0905";
    const p = (a, b, w, h) => x.fillRect(a, b, w || 1, h || 1);
    p(1, 2, 14, 1); p(1, 11, 14, 1); p(1, 2, 1, 10); p(14, 2, 1, 10); p(1, 6, 14, 1);
    for (let i = 0; i < 9; i++) p(2 + i * 1.4 | 0, 3 + i);
    p(0, 1, 16, 1);
  }

  /* ---------- renderers ---------- */

  function renderStatus(state) {
    const linked = isLinked(state);
    $("#statusDot").className = "status-dot " + state.status;
    let label = STATUS_LABELS[state.status] || "Not connected";
    if (linked && state.cipher) label += " · " + (CIPHER_LABELS[state.cipher] || state.cipher).split("-")[0];
    $("#statusLabel").textContent = label;
    $("#disconnectBtn").style.display = state.status === "idle" || !state.status ? "none" : "";
    $("#selfId").textContent = state.local_fingerprint ? "You · " + shortId(state.local_fingerprint) : "You";
    const far = linked ? peerName(state) : "";
    $("#farId").textContent = far || (linked ? "connected" : "nobody yet");
    $("#sendFarName").textContent = far || "Far shore";
    $("#recvFarName").textContent = far || "Far shore";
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

  function renderFileList() {
    const list = $("#fileList");
    list.innerHTML = "";
    const has = S.stagedFiles.length > 0;
    $("#clearFilesBtn").style.display = has ? "" : "none";
    $("#sendFilesBtn").style.display = has ? "" : "none";
    $("#fileTotal").style.display = has ? "" : "none";
    $("#cargoEmpty").style.display = has ? "none" : "";
    $("#cargoFull").style.display = has ? "" : "none";
    if (!has) return;
    S.stagedFiles.forEach((f, idx) => {
      const row = document.createElement("div");
      row.className = "file-row";
      row.innerHTML =
        `<span class="ic">${escapeHtml(extOf(f.name))}</span>` +
        `<span class="name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>` +
        `<span class="size">${formatBytes(f.size)}</span>` +
        `<button class="remove" data-idx="${idx}" title="Remove" type="button">&times;</button>`;
      list.appendChild(row);
    });
    const total = S.stagedFiles.reduce((a, f) => a + (f.size || 0), 0);
    $("#fileTotal").innerHTML =
      `<span>${S.stagedFiles.length} file${S.stagedFiles.length === 1 ? "" : "s"}</span>` +
      `<span class="mono">${formatBytes(total)} total</span>`;
  }

  function renderSendProgress(p) {
    const panel = $("#sendProgressPanel");
    if (!p || p.status === "declined") { panel.style.display = "none"; return; }
    panel.style.display = "";
    S.lastSend = Object.assign({}, S.lastSend || {}, p);
    paintCrossing("send", "send", S.lastSend);
  }

  function renderReceive() {
    const pending = S.incoming && !S.incoming.resolved;
    const r = S.activeRecv;
    const showReq = !!pending;
    const showRecv = !pending && !!r && ["pending", "active", "complete", "error"].includes(r.status);
    const showDone = !pending && !!S.lastSavedDir && (!r || r.status === "complete");

    $("#rReq").style.display = showReq ? "" : "none";
    $("#rRecv").style.display = showRecv ? "" : "none";
    $("#rDone").style.display = showDone ? "" : "none";
    $("#rNone").style.display = (showReq || showRecv || showDone) ? "none" : "";

    if (showReq) {
      const req = S.incoming;
      $("#reqFiles").innerHTML = req.files.map((f) =>
        `<div class="file-row"><span class="ic">${escapeHtml(extOf(f.name))}</span>` +
        `<span class="name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>` +
        `<span class="size">${formatBytes(f.size)}</span><span></span></div>`
      ).join("");
      $("#reqTotal").textContent = formatBytes(req.total);
    }
    if (showRecv) paintCrossing("recv", "recv", r);
    if (showDone) $("#rDonePath").textContent = S.lastSavedDir;
    $("#receiveBadge").classList.toggle("show", !!pending);
  }

  const DIR_ICONS = {
    send: ["................","................","....######......","....#...........","....#.....#.....","....#.....##....","....#..#######..","....#..########.","....#..#######..","....#.....##....","....#.....#.....","....#...........","....######......","................","................","................"],
    recv: ["................","................","......######....","...........#....",".....#.....#....","....##.....#....","..#######..#....",".########..#....","..#######..#....","....##.....#....",".....#.....#....","...........#....","......######....","................","................","................"]
  };
  function pixelIcon(rows) {
    let r = "";
    rows.forEach((row, y) => { for (let x = 0; x < row.length; x++) if (row[x] === "#") r += `<rect x="${x}" y="${y}" width="1" height="1"/>`; });
    return `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" fill="#22170d" aria-hidden="true">${r}</svg>`;
  }

  const STAMPS = {
    complete: ["ok", "Landed"],
    declined: ["no", "Declined"],
    error: ["part", "Lost"],
    active: ["part", "Crossing"],
    pending: ["part", "Waiting"]
  };

  function renderHistory() {
    const list = (S.history || []).slice().sort((a, b) => (b.time || 0) - (a.time || 0));
    const has = list.length > 0;
    $("#historyLedger").style.display = has ? "" : "none";
    $("#historyEmpty").style.display = has ? "none" : "";

    let sent = 0, recv = 0, landed = 0, not = 0;
    list.forEach((h) => {
      if (h.direction === "send") sent++; else recv++;
      if (h.status === "complete") landed += h.size || 0; else not++;
    });
    $("#tSent").textContent = sent;
    $("#tRecv").textContent = recv;
    $("#tLanded").textContent = formatBytes(landed);
    $("#tNot").textContent = not;
    if (!has) return;

    $("#historyTbody").innerHTML = list.map((h) => {
      const names = Array.isArray(h.files) ? h.files : [];
      const count = h.file_count != null ? h.file_count : names.length;
      let label = names[0] || `${count} file${count === 1 ? "" : "s"}`;
      if (names.length > 1) label += ` + ${names.length - 1} more`;
      const out = h.direction === "send";
      const [cls, word] = STAMPS[h.status] || ["part", h.status || "—"];
      return `<tr>` +
        `<td class="mono">${escapeHtml(formatTime((h.time || 0) * 1000))}</td>` +
        `<td><span class="dir">${pixelIcon(out ? DIR_ICONS.send : DIR_ICONS.recv)}${out ? "Sent to other PC" : "From other PC"}</span></td>` +
        `<td class="nm" title="${escapeHtml(names.join(", "))}">${escapeHtml(label)}</td>` +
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
    const dir = s.download_dir || "—";
    const parts = dir.split(/[\\/]/).filter(Boolean);
    $("#sideSaveDir").textContent = parts.length > 2 ? parts.slice(-2).join("\\") : dir;
    $("#sideSaveDir").title = dir;
  }

  function renderSettingsForm(s) {
    $("#downloadDirDisplay").textContent = s.download_dir || "—";
    $("#downloadDirDisplay").title = s.download_dir || "";
    $("#startOnBootToggle").checked = !!s.start_on_boot;
    $("#notificationsToggle").checked = !!s.notifications;
    $("#upnpToggle").checked = !!s.upnp_enabled;
    $("#manualPortInput").value = s.manual_port;
    $("#advertiseIpInput").value = s.advertise_ip || "";
    $("#requireConfirmToggle").checked = !!s.require_confirmation;
    $("#autoAcceptToggle").checked = !!s.auto_accept_paired;
    $("#cipherSelect").value = s.cipher;
    $("#verifyIntegrityToggle").checked = !!s.verify_integrity;
    $("#bandwidthInput").value = s.bandwidth_limit_mbps;
    $("#chunkSizeSelect").value = String(s.chunk_size_kb);
  }

  /* ---------- actions ---------- */

  async function refreshState() {
    const state = await api.get_state();
    if (!state || typeof state !== "object" || state.ok === false) return state;
    S.appState = state;
    S.history = state.history || [];
    renderStatus(state);
    if (S.view === "connect") renderConnect(state);
    renderHistory();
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
    if (!accept) showToast("Transfer declined.");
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
  }

  async function chooseFiles() {
    const res = await api.browse_files();
    if (res && res.paths) {
      res.paths.forEach((p) => S.stagedFiles.push({
        path: p.path || p, name: p.name || String(p).split(/[\\/]/).pop(), size: p.size || 0
      }));
      renderFileList();
    }
  }

  /* ---------- wiring ---------- */

  function wire() {
    $$(".tab").forEach((btn) =>
      btn.addEventListener("click", () => switchView(btn.dataset.view)));

    $("#disconnectBtn").addEventListener("click", async () => {
      await api.disconnect();
      showToast("Disconnected.");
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

    $("#browseBtn").addEventListener("click", chooseFiles);
    $("#browseMoreBtn").addEventListener("click", chooseFiles);

    $("#fileList").addEventListener("click", (e) => {
      const btn = e.target.closest(".remove");
      if (!btn) return;
      S.stagedFiles.splice(Number(btn.dataset.idx), 1);
      renderFileList();
    });

    $("#clearFilesBtn").addEventListener("click", () => {
      S.stagedFiles = [];
      renderFileList();
    });

    $("#sendFilesBtn").addEventListener("click", async () => {
      if (!S.stagedFiles.length) return;
      if (!S.appState || S.appState.status !== "connected") {
        showToast("Connect to the other computer first.", "error");
        return;
      }
      const res = await api.send_files(S.stagedFiles.map((f) => f.path));
      if (!res || !res.ok) {
        showToast((res && res.error) || "Could not start the transfer.", "error");
        return;
      }
      showToast("Sending…", "success");
    });

    $("#acceptIncomingBtn").addEventListener("click", () => respondIncoming(true));
    $("#declineIncomingBtn").addEventListener("click", () => respondIncoming(false));

    /* settings */
    const fields = [
      ["startOnBootToggle", "start_on_boot", "checked"],
      ["notificationsToggle", "notifications", "checked"],
      ["upnpToggle", "upnp_enabled", "checked"],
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
      const res = await api.browse_download_dir();
      if (res && res.path && S.settings) {
        S.settings.download_dir = res.path;
        $("#downloadDirDisplay").textContent = res.path;
        $("#downloadDirDisplay").title = res.path;
        markDirty();
      }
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

  function handleEvent(evt) {
    const d = evt.data || {};
    switch (evt.type) {
      case "status":
        refreshState();
        if (d.status === "connected") {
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
        $("#joinStatus").style.display = "none";
        showToast(d.error || "Connection failed.", "error");
        refreshState();
        break;
      case "disconnected":
        showToast("The other computer disconnected.");
        S.incoming = null;
        if (S.activeRecv && (S.activeRecv.status === "active" || S.activeRecv.status === "pending")) {
          S.activeRecv = Object.assign({}, S.activeRecv, { status: "error" });
        }
        if (S.lastSend && (S.lastSend.status === "active" || S.lastSend.status === "pending")) {
          renderSendProgress({ status: "error" });
        }
        renderReceive();
        refreshState();
        break;
      case "transfer_progress":
        if (d.direction === "send") {
          renderSendProgress(d);
          if (d.status === "complete") {
            showToast("Files sent and verified.", "success");
            notify("Acheron Transfer", "Files sent and verified.");
            S.stagedFiles = [];
            renderFileList();
          } else if (d.status === "declined") {
            showToast("The other person declined the transfer.");
          } else if (d.status === "error") {
            showToast(d.error || "Transfer failed.", "error");
          }
        } else {
          S.activeRecv = Object.assign({}, (S.activeRecv && (!d.transfer_id || S.activeRecv.transfer_id === d.transfer_id)) ? S.activeRecv : {}, d);
          if (d.status === "complete" && d.save_dir) {
            S.lastSavedDir = d.save_dir;
            notify("Acheron Transfer", "Files received to " + d.save_dir);
          } else if (d.status === "error") {
            showToast(d.error || "Transfer failed.", "error");
          } else if (d.status === "active" || d.status === "pending") {
            S.lastSavedDir = "";
          }
          renderReceive();
          if (S.view !== "receive" && d.status === "complete") showToast("Files received.", "success");
        }
        break;
      case "incoming_request":
        if (d.auto) { showToast("Incoming transfer accepted automatically."); break; }
        S.incoming = {
          id: d.transfer_id, files: d.files || [], total: d.total || 0, resolved: false
        };
        $("#receiveBadge").classList.add("show");
        showToast("Incoming files. Open the Receive tab.");
        notify("Acheron Transfer", "Incoming file transfer.");
        renderReceive();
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

  /* ---------- start ---------- */

  async function bootstrap() {
    wire();
    drawCrate();
    makeFerry("send", "#sendFerry", "send");
    makeFerry("recv", "#recvFerry", "recv");
    if (window.Ferryman) {
      try { new window.Ferryman.Ferry($("#calmFerry"), { moored: true, cssPx: 4, minH: 0 }); } catch (e) { /* decorative */ }
    }
    renderFileList();
    await refreshState();
    await loadSettings();
    renderReceive();
    setInterval(pollOnce, 400);
    pollOnce();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
