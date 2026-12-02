/* AetherLink — simple UI logic.
   Talks to station/main.py through the injected window.pywebview.api bridge.
   Plain vanilla JS, no build step, no external network. */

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
      showToast("Not connected to the AetherLink program. Start it with AcheronTransfer.exe or run_station.bat.", "error");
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
    lastEventId: 0,
    stagedFiles: [],      // [{path, name, size}]
    incoming: null,       // pending incoming request
    activeRecv: null,     // latest recv transfer_progress
    lastSavedDir: "",
    reachability: null,
    history: []
  };

  const STATUS_LABELS = {
    idle: "Not connected",
    hosting: "Hosting — waiting for peer",
    connecting: "Connecting…",
    connected: "Connected",
    transferring: "Transferring"
  };

  const CIPHER_LABELS = {
    "chacha20-poly1305": "ChaCha20-Poly1305",
    "aes-256-gcm": "AES-256-GCM"
  };

  /* ---------- renderers ---------- */

  function renderStatus(state) {
    $("#statusDot").className = "status-dot " + state.status;
    $("#statusLabel").textContent = STATUS_LABELS[state.status] || "Not connected";
    $("#disconnectBtn").style.display = state.status === "idle" ? "none" : "";
  }

  function renderConnect(state) {
    const isHost = S.connectMode === "host";
    $("#modeHostBtn").classList.toggle("active", isHost);
    $("#modeHostBtn").setAttribute("aria-selected", String(isHost));
    $("#modeJoinBtn").classList.toggle("active", !isHost);
    $("#modeJoinBtn").setAttribute("aria-selected", String(!isHost));
    $("#hostPane").classList.toggle("hidden", !isHost);
    $("#joinPane").classList.toggle("hidden", isHost);

    if (state.status === "hosting" && state.connection_code) {
      $("#connectionCodeDisplay").textContent = state.connection_code;
      $("#waitingIndicator").style.display = "";
      $("#hostToggleBtn").textContent = "Stop Hosting";
    } else if ((state.status === "connected" || state.status === "transferring") && state.connection_code) {
      $("#connectionCodeDisplay").textContent = state.connection_code;
      $("#waitingIndicator").style.display = "none";
      $("#hostToggleBtn").textContent = "Stop Hosting";
    } else {
      $("#connectionCodeDisplay").textContent = "Click “Start Hosting” to get a code";
      $("#waitingIndicator").style.display = "none";
      $("#hostToggleBtn").textContent = "Start Hosting";
      if (state.status === "idle") S.reachability = null;
    }
    renderReachBanner();

    $("#infoFingerprint").textContent = state.local_fingerprint || "—";
    $("#infoPeer").textContent = (state.peer && (state.peer.ip || state.peer.fingerprint)) || "—";
    $("#infoCipher").textContent =
      (state.status === "connected" || state.status === "transferring")
        ? (CIPHER_LABELS[state.cipher] || state.cipher || "—") : "—";
  }

  function renderReachBanner() {
    const el = $("#reachBanner");
    const r = S.reachability;
    const active = S.appState &&
      ["hosting", "connected", "transferring"].includes(S.appState.status);
    if (!r || !active) { el.style.display = "none"; return; }
    el.style.display = "";
    const port = r.port || 47600;
    if (r.advertised) {
      el.className = "banner good";
      el.innerHTML =
        `<b>Your code advertises ${escapeHtml(r.public_ip || "")}</b> (set manually in Settings). ` +
        `The other person must be able to reach that address — for example, both PCs on the same Tailscale network.`;
    } else if (r.double_nat) {
      el.className = "banner bad";
      const vpnHint = r.vpn_ip
        ? `<br><br><b>Good news — Tailscale is running on this PC (${escapeHtml(r.vpn_ip)}).</b> ` +
          `If the other person joins your Tailscale network, enter <span class="mono">${escapeHtml(r.vpn_ip)}</span> ` +
          `under Settings → Advertised address, save, and Start Hosting again.`
        : `<br><br><b>Plan B:</b> install the free Tailscale app on both PCs, join the same network, ` +
          `then enter your Tailscale IP (100.x.x.x) under Settings → Advertised address and host again.`;
      el.innerHTML =
        `<b>Hosting from this network won't work.</b> Your internet provider shares one address ` +
        `between customers (CGNAT), so nobody outside can reach this PC.<br><br>` +
        `<b>Easiest:</b> have the <i>other person</i> click Start Hosting and paste <i>their</i> code ` +
        `in your Join tab.` + vpnHint;
    } else if (r.upnp) {
      el.className = "banner good";
      el.innerHTML =
        `<b>Port ${port} opened automatically.</b> Your code should work — ` +
        `send it to the other person and keep this window open.`;
    } else {
      el.className = "banner warn";
      el.innerHTML =
        `<b>Your router didn't open the port automatically,</b> so the other person ` +
        `probably can't connect yet. Two fixes:<br><br>` +
        `<b>Option 1 — swap roles (easiest):</b> the other person clicks Start Hosting and you ` +
        `paste <i>their</i> code in the Join tab. Joining works through any router.<br>` +
        `<details><summary><b>Option 2 — forward port ${port} on your router</b> (click for steps)</summary>` +
        `<ol>` +
        `<li>Open your router's admin page — usually <span class="mono">http://192.168.1.1</span> or <span class="mono">http://192.168.0.1</span>.</li>` +
        `<li>Log in (credentials are often printed on the router).</li>` +
        `<li>Find <b>Port Forwarding</b> (may be under Advanced, NAT, or Virtual Server).</li>` +
        `<li>Add a rule: protocol <b>TCP</b>, external port <b>${port}</b>, forwarded to this PC, internal port <b>${port}</b>.</li>` +
        `<li>Make sure Windows Firewall allowed Acheron Transfer.</li>` +
        `<li>Stop Hosting, Start Hosting again, and send the new code.</li>` +
        `</ol></details>`;
    }
  }

  function renderFileList() {
    const list = $("#fileList");
    list.innerHTML = "";
    const has = S.stagedFiles.length > 0;
    $("#clearFilesBtn").style.display = has ? "" : "none";
    $("#sendFilesBtn").style.display = has ? "" : "none";
    $("#fileTotal").style.display = has ? "" : "none";
    if (!has) return;
    S.stagedFiles.forEach((f, idx) => {
      const row = document.createElement("div");
      row.className = "file-row";
      row.innerHTML =
        `<span class="name">${escapeHtml(f.name)}</span>` +
        `<span class="size">${formatBytes(f.size)}</span>` +
        `<button class="remove" data-idx="${idx}" title="Remove" type="button">&times;</button>`;
      list.appendChild(row);
    });
    const total = S.stagedFiles.reduce((a, f) => a + (f.size || 0), 0);
    $("#fileTotal").textContent =
      `${S.stagedFiles.length} file${S.stagedFiles.length === 1 ? "" : "s"}, ${formatBytes(total)} total`;
  }

  function renderSendProgress(p) {
    const panel = $("#sendProgressPanel");
    if (!p || p.status === "declined") { panel.style.display = "none"; return; }
    panel.style.display = "";
    const pct = Math.round(p.percent || 0);
    $("#sendProgressPct").textContent = pct + "%";
    $("#sendBar").style.width = pct + "%";
    $("#sendStats").innerHTML =
      `<span>${formatBytes(p.moved_bytes)} / ${formatBytes(p.total_bytes)}</span>` +
      `<span>${formatBytes(p.speed_bps || 0)}/s</span>` +
      `<span>ETA ${formatEta(p.eta_seconds)}</span>`;
  }

  function renderReceive() {
    const content = $("#receiveContent");
    if (S.incoming && !S.incoming.resolved) {
      const req = S.incoming;
      content.innerHTML =
        `<div class="card">` +
        `<div class="card-title">The other person wants to send you files</div>` +
        `<div class="incoming-list">` +
        req.files.map((f) =>
          `<div class="incoming-row"><span>${escapeHtml(f.name)}</span><span>${formatBytes(f.size)}</span></div>`
        ).join("") +
        `</div>` +
        `<div class="file-total">Total: ${formatBytes(req.total)}</div>` +
        `<div class="btn-row">` +
        `<button class="btn btn-primary" id="acceptIncomingBtn">Accept</button>` +
        `<button class="btn btn-danger" id="declineIncomingBtn">Decline</button>` +
        `</div></div>`;
      $("#acceptIncomingBtn").addEventListener("click", () => respondIncoming(true));
      $("#declineIncomingBtn").addEventListener("click", () => respondIncoming(false));
    } else if (S.activeRecv && S.activeRecv.status === "active") {
      const p = S.activeRecv;
      const pct = Math.round(p.percent || 0);
      content.innerHTML =
        `<div class="card">` +
        `<div class="card-label">Receiving… ${pct}%</div>` +
        `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>` +
        `<div class="progress-stats">` +
        `<span>${formatBytes(p.moved_bytes)} / ${formatBytes(p.total_bytes)}</span>` +
        `<span>${formatBytes(p.speed_bps || 0)}/s</span>` +
        `<span>ETA ${formatEta(p.eta_seconds)}</span>` +
        `</div></div>`;
    } else if (S.lastSavedDir) {
      content.innerHTML =
        `<div class="card empty">Transfer complete. Files saved to:<br>` +
        `<span class="mono">${escapeHtml(S.lastSavedDir)}</span></div>`;
    } else {
      content.innerHTML = `<div class="card empty">No incoming transfers.</div>`;
    }
    $("#receiveBadge").classList.toggle("show", !!(S.incoming && !S.incoming.resolved));
  }

  function renderHistory() {
    const tbody = $("#historyTbody");
    const empty = $("#historyEmpty");
    const table = $("#historyTable");
    if (!S.history || S.history.length === 0) {
      table.style.display = "none";
      empty.style.display = "";
      return;
    }
    table.style.display = "";
    empty.style.display = "none";
    tbody.innerHTML = S.history.slice().sort((a, b) => (b.time || 0) - (a.time || 0)).map((h) => {
      const names = Array.isArray(h.files) ? h.files.join(", ") : "";
      const ok = h.status === "complete";
      return `<tr>` +
        `<td>${formatTime((h.time || 0) * 1000)}</td>` +
        `<td>${h.direction === "send" ? "Sent" : "Received"}</td>` +
        `<td title="${escapeHtml(names)}">${h.file_count != null ? h.file_count : ""}</td>` +
        `<td>${formatBytes(h.size)}</td>` +
        `<td class="${ok ? "ok" : "bad"}">${escapeHtml(h.status || "")}</td>` +
        `</tr>`;
    }).join("");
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
    S.appState = state;
    S.history = (state && state.history) || [];
    renderStatus(state);
    if (S.view === "connect") renderConnect(state);
    if (S.view === "history") renderHistory();
    $("#settingsFingerprint").textContent = state.local_fingerprint || "—";
    if (state.version) $("#versionTag").textContent = state.version;
    return state;
  }

  async function loadSettings() {
    S.settings = await api.get_settings();
    renderSettingsForm(S.settings);
    $("#settingsSaveBar").classList.remove("show");
  }

  function markDirty() {
    $("#settingsSaveBar").classList.add("show");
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
        showToast("Copy failed — select the code and copy it manually.", "error");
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
      $("#joinStatus").textContent = "Connecting…";
      await refreshState();
    });
    $("#joinCodeInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("#joinBtn").click();
    });

    $("#browseBtn").addEventListener("click", async () => {
      const res = await api.browse_files();
      if (res && res.paths) {
        res.paths.forEach((p) => S.stagedFiles.push({
          path: p.path || p, name: p.name || String(p).split(/[\\/]/).pop(), size: p.size || 0
        }));
        renderFileList();
      }
    });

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
      if (res && res.path) {
        S.settings.download_dir = res.path;
        $("#downloadDirDisplay").textContent = res.path;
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
        $("#settingsSaveBar").classList.remove("show");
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
          showToast("Connected — encrypted link ready.", "success");
        }
        break;
      case "hosting_ready":
        S.reachability = d;
        refreshState();
        break;
      case "handshake_step":
        $("#joinStatus").style.display = "";
        $("#joinStatus").textContent = "Connecting… (" + (d.step || "") + ")";
        break;
      case "connect_failed":
        $("#joinStatus").style.display = "none";
        showToast(d.error || "Connection failed.", "error");
        refreshState();
        break;
      case "disconnected":
        showToast("The other computer disconnected.");
        S.incoming = null;
        S.activeRecv = null;
        if (S.view === "receive") renderReceive();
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
          S.activeRecv = d;
          if (d.status === "complete" && d.save_dir) {
            S.lastSavedDir = d.save_dir;
            notify("Acheron Transfer", "Files received to " + d.save_dir);
          } else if (d.status === "error") {
            showToast(d.error || "Transfer failed.", "error");
          }
          if (S.view === "receive") renderReceive();
          else if (d.status === "complete") showToast("Files received.", "success");
        }
        break;
      case "incoming_request":
        if (d.auto) { showToast("Incoming transfer accepted automatically."); break; }
        S.incoming = {
          id: d.transfer_id, files: d.files || [], total: d.total || 0, resolved: false
        };
        $("#receiveBadge").classList.add("show");
        showToast("Incoming files — open the Receive tab.");
        notify("Acheron Transfer", "Incoming file transfer.");
        if (S.view === "receive") renderReceive();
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
