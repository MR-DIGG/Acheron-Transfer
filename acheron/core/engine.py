"""LinkEngine: the shared, UI-agnostic brain for a secure link.

Both the Station (GUI) and the Node (endpoint) drive this class. It owns the
lifecycle of a connection (host or join), a half-duplex message worker, an event
stream consumers can poll, and the send/receive transfer flows. No GUI or
network-framework dependencies, so it is fully unit-testable over loopback.

Concurrency model
-----------------
One background "worker" thread owns the socket after a connection is up. It
alternates between: draining an outbound command queue (user asked to send) and
polling the socket for inbound frames (a peer offering us files). Transfers are
half-duplex — one at a time — which keeps the protocol simple and robust.
"""

from __future__ import annotations

import json
import os
import queue
import select
import shutil
import socket
import struct
import threading
import time
from dataclasses import dataclass, field
from typing import List, Optional

from . import lan
from . import protocol as p
from . import transfer as T
from . import transport
from .connection_code import ConnectionCode
from .config import Config
from .crypto import CIPHER_CHACHA, Session
from .journal import Journal

# Idle keepalive interval. NAT routers silently drop idle TCP mappings (often
# after 60-300s); a periodic encrypted ping keeps the tunnel alive and lets us
# detect a dead peer instead of discovering it on the next transfer attempt.
KEEPALIVE_INTERVAL = 20.0
# Both sides ping every 20 s while idle, so hearing nothing for this long means
# the other computer is gone (asleep, unplugged, off the network).
IDLE_DEAD_AFTER = 75.0
INCOMING_PROMPT = 120.0     # how long the Accept / Decline prompt for files waits
LAN_PROMPT = 60.0           # how long a local connection request waits for an answer
DISK_MARGIN = 64 * 1024 * 1024


@dataclass
class _Events:
    lock: threading.Lock = field(default_factory=threading.Lock)
    items: list = field(default_factory=list)
    seq: int = 0

    def emit(self, etype: str, data: dict):
        with self.lock:
            # Progress updates replace the previous unread one of the same
            # direction, so a busy crossing never floods the log.
            if etype == "transfer_progress" and self.items:
                last = self.items[-1]
                if last["type"] == etype and last["data"].get("direction") == data.get("direction") \
                        and last["data"].get("status") == data.get("status"):
                    self.items.pop()
            self.seq += 1
            self.items.append({"id": self.seq, "type": etype, "data": data})
            # keep the log bounded
            if len(self.items) > 500:
                self.items = self.items[-500:]

    def since(self, since_id: int):
        with self.lock:
            evs = [e for e in self.items if e["id"] > since_id]
            last = self.items[-1]["id"] if self.items else since_id
        return evs, last


class LinkEngine:
    def __init__(self, config: Config, device_name: str = "AetherLink",
                 local_fingerprint: str = ""):
        self.config = config
        self.device_name = device_name
        self.local_fingerprint = local_fingerprint
        self.events = _Events()

        self.status = "idle"      # idle|hosting|connecting|connected|transferring
        self.mode = ""            # host|join
        self.peer = {}
        self.cipher = ""
        self.connection_code = ""
        self.public_ip = ""
        self.port = 0

        self._sock: Optional[socket.socket] = None
        self._session: Optional[Session] = None
        self._host_handle = None
        self._worker: Optional[threading.Thread] = None
        self._cmd_q: "queue.Queue" = queue.Queue()
        self._running = False
        self._send_lock = threading.Lock()

        self._incoming_decision: Optional[bool] = None
        self._incoming_event = threading.Event()

        self.history: List[dict] = []
        self.lan: Optional[lan.LanService] = None
        self._lan_request: Optional[dict] = None     # someone on the network asking to connect
        self._lan_decision: Optional[bool] = None
        self._lan_event = threading.Event()
        self._pending_sock: Optional[socket.socket] = None   # our own outgoing local request
        self.journal = Journal(config.path.parent / "crossings.json")
        self._ctl = None            # (direction, T.Controls) of the running crossing
        self.transfer: dict = {}    # latest progress snapshot per direction

    # -- state snapshot -------------------------------------------------------
    def state(self) -> dict:
        return {
            "status": self.status, "mode": self.mode, "peer": self.peer,
            "cipher": self.cipher, "connection_code": self.connection_code,
            "local_fingerprint": self.local_fingerprint,
            "public_ip": self.public_ip, "port": self.port,
            "settings": self.config.values, "history": self.history[-100:],
            "device_name": self.device_name,
            "unfinished": self.unfinished(),
            "transfer": self.transfer,
            "lan": self.lan_state(),
        }

    def _set_status(self, s: str):
        self.status = s
        self.events.emit("status", {"status": s, "peer": self.peer,
                                    "cipher": self.cipher})

    # -- hosting --------------------------------------------------------------
    def start_hosting(self) -> dict:
        if self.status not in ("idle",):
            return {"ok": False, "error": "already active"}
        self.mode = "host"
        self._set_status("hosting")
        cfg = self.config
        try:
            handle = transport.open_host(
                preferred_port=int(cfg["manual_port"]),
                use_upnp=bool(cfg["upnp_enabled"]),
                cipher=cfg["cipher"],
                on_status=lambda m: self.events.emit("log", {"msg": m}),
                advertise_ip=str(cfg["advertise_ip"] or "").strip(),
            )
        except Exception as exc:  # noqa: BLE001
            self.status = "idle"
            return {"ok": False, "error": f"could not open port: {exc}"}
        self._host_handle = handle
        self.public_ip = handle.code.public_ip
        self.port = handle.port
        self.cipher = handle.code.cipher
        self.connection_code = handle.code.encode()
        # When hosting looks unreachable, check for a mesh-VPN (Tailscale)
        # interface so the UI can suggest a working escape hatch.
        vpn_ip = ""
        if handle.double_nat or not handle.external_mapped:
            vpn_ip = transport.detect_vpn_ip() or ""
        info = {
            "connection_code": self.connection_code,
            "public_ip": self.public_ip, "port": self.port,
            "upnp": handle.external_mapped,
            "double_nat": handle.double_nat,
            "advertised": handle.advertised,
            "vpn_ip": vpn_ip,
        }
        self.events.emit("hosting_ready", info)
        threading.Thread(target=self._await_peer, daemon=True).start()
        return {"ok": True, **info}

    def _await_peer(self):
        """Accept callers until one completes the handshake. A caller with the
        wrong code, a port scanner, or junk bytes is dropped and we keep
        listening; only closing the listener ends this loop."""
        handle = self._host_handle
        while handle is not None and handle is self._host_handle:
            try:
                conn, session, addr = transport.accept_peer(handle)
            except transport.HandshakeFailed as exc:
                self.events.emit("log", {"msg": f"ignored a connection that failed the handshake: {exc}"})
                continue
            except Exception as exc:  # noqa: BLE001 - listener closed
                if self.status == "hosting" and handle is self._host_handle:
                    self.events.emit("log", {"msg": f"host stopped: {exc}"})
                return
            if handle is not self._host_handle or self.status != "hosting":
                conn.close()           # we stopped hosting (or linked another way) meanwhile
                return
            self._begin_session(conn, session, {"ip": addr[0]})
            return

    # -- joining --------------------------------------------------------------
    def join(self, code_text: str) -> dict:
        if self.status not in ("idle",):
            return {"ok": False, "error": "already active"}
        try:
            code = ConnectionCode.decode(code_text)
        except ValueError as exc:
            return {"ok": False, "error": f"invalid code: {exc}"}
        self.mode = "join"
        self._set_status("connecting")
        self.cipher = code.cipher
        self.events.emit("handshake_step", {"step": "resolving"})

        def worker():
            try:
                self.events.emit("handshake_step", {"step": "handshake"})
                conn, session = transport.join(code)
                self.events.emit("handshake_step", {"step": "verified"})
                self._begin_session(conn, session, {"ip": code.public_ip})
                self.events.emit("handshake_step", {"step": "encrypted"})
            except Exception as exc:  # noqa: BLE001
                self.status = "idle"
                self.events.emit("connect_failed", {"error": str(exc)})

        threading.Thread(target=worker, daemon=True).start()
        return {"ok": True}

    # -- session lifecycle ----------------------------------------------------
    def _begin_session(self, conn, session, peer):
        transport.tune(conn)
        self._sock = conn
        self._session = session
        self.peer = {"ip": peer.get("ip", ""),
                     "fingerprint": session.peer_fingerprint,
                     "name": peer.get("name") or "peer",
                     "safety": getattr(session, "safety_number", ""),
                     "local": bool(peer.get("local"))}
        self.cipher = session.cipher_name
        self._set_status("connected")
        uf = self.unfinished()
        if uf:
            self.events.emit("unfinished", uf)
        self._running = True
        self._worker = threading.Thread(target=self._run_worker, daemon=True)
        self._worker.start()

    def _run_worker(self):
        try:
            self._worker_loop()
        except Exception as exc:  # noqa: BLE001 - never leave the app stuck
            self.events.emit("log", {"msg": f"link error: {exc}"})
            self._on_disconnect()

    def _worker_loop(self):
        sock = self._sock
        assert sock is not None
        last_keepalive = time.time()
        last_heard = time.time()
        while self._running:
            # 1) outbound command?
            try:
                cmd = self._cmd_q.get_nowait()
            except queue.Empty:
                cmd = None
            if cmd is not None:
                if cmd[0] == "send":
                    self._do_send(cmd[1], cmd[2], cmd[3] if len(cmd) > 3 else None)
                    last_keepalive = last_heard = time.time()
                    if not self._running:
                        return
                elif cmd[0] == "control":
                    try:
                        sock.settimeout(None)
                        p.send_control(sock, self._session, cmd[1])
                    except (ConnectionError, OSError):
                        self._on_disconnect()
                        return
                continue
            # 2) idle keepalive so NAT mappings stay warm
            now = time.time()
            if now - last_keepalive >= KEEPALIVE_INTERVAL:
                try:
                    sock.settimeout(None)
                    p.send_frame(sock, self._session, p.T_KEEPALIVE, b"")
                except (ConnectionError, OSError):
                    self._on_disconnect()
                    return
                last_keepalive = now
            if now - last_heard > IDLE_DEAD_AFTER:
                self.events.emit("log", {"msg": "the other computer stopped answering"})
                self._on_disconnect()
                return
            # 3) poll for inbound frame
            sock.settimeout(0.25)
            try:
                first = _recv_frame_polled(sock, self._session)
            except socket.timeout:
                continue
            except (ConnectionError, OSError, p.ProtocolError):
                self._on_disconnect()
                return
            if first is None:
                continue
            last_heard = time.time()
            ftype, body = first
            if ftype == p.T_CONTROL:
                try:
                    msg = json.loads(body.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    self.events.emit("log", {"msg": "ignored malformed control frame"})
                    continue
                if msg.get("op") == "manifest" and isinstance(msg.get("files"), list):
                    self._handle_incoming(msg)
                    last_keepalive = last_heard = time.time()
                    if not self._running:
                        return
                elif msg.get("op") == "forget" and msg.get("transfer_id"):
                    # the sender gave up on an unfinished crossing: drop our kept pieces
                    self.journal.forget_recv(str(msg["transfer_id"]))

    def _progress(self, snap: dict):
        self.transfer[snap.get("direction", "send")] = snap
        self.events.emit("transfer_progress", snap)

    def _do_send(self, paths, transfer_id: str, already_done=None):
        cfg = self.config
        try:
            specs, manifest = T.build_manifest(paths, transfer_id)
        except OSError as exc:
            self._progress({"transfer_id": transfer_id, "direction": "send",
                            "status": "error", "error": f"cannot read file: {exc}"})
            return
        self._set_status("transferring")
        self._sock.settimeout(T.SOCKET_TIMEOUT)
        # Clamp so a bad setting can never exceed the protocol frame cap.
        chunk_size = min(max(int(cfg["chunk_size_kb"]), 4), 4096) * 1024
        ctl = T.Controls()
        self._ctl = ("send", ctl)
        try:
            ts = T.send_files(
                self._sock, self._session, specs, manifest,
                chunk_size=chunk_size,
                bandwidth_mbps=float(cfg["bandwidth_limit_mbps"]),
                progress=self._progress, controls=ctl,
                already_done=already_done,
                journal=lambda k, d: self.journal.send_event("", k, d),
                yield_to_peer=(self.mode == "join"))
        except Exception as exc:  # noqa: BLE001 - any failure ends the link cleanly
            self._ctl = None
            last = dict(self.transfer.get("send") or {}, status="error",
                        error=_describe(exc), direction="send")
            self._progress(last)
            self._record_history_snap(last, "send")
            self._on_disconnect()
            return
        self._ctl = None
        if ts.status == "yielded":
            # Both pressed Send at once and the other side goes first. Take
            # their crossing, then offer ours again.
            self._handle_incoming(ts.peer_manifest)
            if self._running:
                self._cmd_q.put(("send", paths, transfer_id, already_done))
            return
        self._record_history(ts, "send")
        self._set_status("connected")

    def _handle_incoming(self, manifest: dict):
        cfg = self.config
        auto = bool(cfg["auto_accept_paired"]) or not bool(cfg["require_confirmation"])
        resume = bool(manifest.get("resume"))
        tid = str(manifest["transfer_id"])
        kept = self.journal.partials(tid) if resume else {}
        refused = self._space_problem(manifest, kept)
        if refused:
            self.events.emit("incoming_refused", {"transfer_id": tid, "error": refused})
            self.events.emit("log", {"msg": refused})
        else:
            self.events.emit("incoming_request", {
                "transfer_id": manifest["transfer_id"], "files": manifest["files"],
                "file_count": manifest.get("file_count", len(manifest["files"])),
                "total": manifest.get("total", 0), "peer": self.peer, "auto": auto,
                "resume": resume, "delivered": manifest.get("delivered") or [],
                "partials": {str(k): os.path.getsize(v) for k, v in self.journal.partials(tid).items()}})
        if refused:
            decision = False
        elif auto:
            decision = True
        else:
            decision = self._wait_for_answer()
        if decision:
            self._set_status("transferring")
        self._sock.settimeout(T.SOCKET_TIMEOUT)
        ctl = T.Controls()
        self._ctl = ("recv", ctl)
        try:
            ts = T.recv_files(
                self._sock, self._session, manifest,
                save_dir=cfg["download_dir"], accept=decision,
                verify=bool(cfg["verify_integrity"]),
                progress=self._progress, controls=ctl,
                partials=kept if resume else None,
                journal=lambda k, d: self.journal.recv_event("", k, d))
        except Exception as exc:  # noqa: BLE001 - any failure ends the link cleanly
            self._ctl = None
            last = dict(self.transfer.get("recv") or {}, status="error",
                        error=_describe(exc), direction="recv")
            self._progress(last)
            if decision:
                self._record_history_snap(last, "recv")
            self._on_disconnect()
            return
        self._ctl = None
        if decision:
            self._record_history(ts, "recv")
        self._set_status("connected")

    def _wait_for_answer(self) -> bool:
        """Wait for Accept / Decline, pinging the sender meanwhile so it knows
        we're still here while the person decides."""
        self._incoming_decision = None
        self._incoming_event.clear()
        end = time.time() + INCOMING_PROMPT
        while time.time() < end:
            if self._incoming_event.wait(timeout=5):
                break
            try:
                p.send_frame(self._sock, self._session, p.T_KEEPALIVE, b"")
            except (OSError, AttributeError):
                break
        return bool(self._incoming_decision)

    def _space_problem(self, manifest: dict, kept: dict) -> str:
        """A reason to refuse the crossing because it can't fit, or ""."""
        try:
            total = int(manifest.get("total", 0) or 0)
        except (TypeError, ValueError):
            return ""
        files = manifest.get("files") or []
        done = set(int(i) for i in (manifest.get("delivered") or []) if str(i).isdigit())
        for i in done:
            if 0 <= i < len(files) and isinstance(files[i], dict):
                total -= int(files[i].get("size", 0) or 0)
        for pth in kept.values():
            try:
                total -= os.path.getsize(pth)
            except OSError:
                pass
        folder = self.config["download_dir"]
        try:
            os.makedirs(folder, exist_ok=True)
            free = shutil.disk_usage(folder).free
        except OSError:
            return ""
        if total + DISK_MARGIN > free:
            return (f"Not enough space to receive: the crossing needs {_size(max(total, 0))} "
                    f"but only {_size(free)} is free in {folder}.")
        return ""

    def respond_incoming(self, accept: bool) -> dict:
        self._incoming_decision = accept
        self._incoming_event.set()
        return {"ok": True}

    def send_files(self, paths) -> dict:
        """paths: file paths or FileSpec objects. While a crossing is already
        going out, the files join the back of its line instead."""
        if self.status not in ("connected", "transferring"):
            return {"ok": False, "error": "not connected"}
        if not paths:
            return {"ok": False, "error": "no files selected"}
        if self._ctl and self._ctl[0] == "send":
            try:
                specs = [x if isinstance(x, T.FileSpec) else T.spec_from_path(x) for x in paths]
            except OSError as exc:
                return {"ok": False, "error": f"cannot read file: {exc}"}
            self._ctl[1].put("add", specs=specs)
            return {"ok": True, "added": len(specs)}
        tid = T.new_transfer_id()
        self._cmd_q.put(("send", paths, tid))
        return {"ok": True, "transfer_id": tid}

    def control(self, action: str, **kw) -> dict:
        """pause | resume | cancel | skip (idx) | order (order) for the running crossing."""
        if action not in ("pause", "resume", "cancel", "skip", "order"):
            return {"ok": False, "error": "unknown action"}
        if not self._ctl:
            return {"ok": False, "error": "nothing is crossing"}
        self._ctl[1].put(action, **kw)
        return {"ok": True}

    def unfinished(self):
        """Summary of the newest outgoing crossing that never finished, or None."""
        c = self.journal.unfinished_send()
        if not c:
            return None
        done = set(c.get("done", []))
        files = []
        for i, f in enumerate(c.get("files", [])):
            files.append({"name": f.get("name", ""), "size": f.get("size", 0), "rel": f.get("rel", ""),
                          "path": f.get("path", ""),
                          "delivered": i in done, "missing": i not in done and not os.path.isfile(f.get("path", ""))})
        return {"transfer_id": c["transfer_id"], "time": c.get("time", 0), "files": files}

    def finish_unfinished(self) -> dict:
        c = self.journal.unfinished_send()
        if not c:
            return {"ok": False, "error": "nothing to finish"}
        if self.status != "connected" or self._ctl:
            return {"ok": False, "error": "connect first, and wait for the current crossing to end"}
        done = set(c.get("done", []))
        specs = []
        for i, f in enumerate(c["files"]):
            size = f.get("size", 0)
            if i not in done:
                try:
                    size = os.path.getsize(f["path"])
                except OSError:
                    done.add(i)          # the file is gone: nothing left to send for it
            specs.append(T.FileSpec(path=f["path"], name=f["name"], size=size, rel=f.get("rel", "")))
        self._cmd_q.put(("send", specs, c["transfer_id"], sorted(done)))
        return {"ok": True}

    def forget_unfinished(self) -> dict:
        c = self.journal.unfinished_send()
        if not c:
            return {"ok": True}
        self.journal.forget_send(c["transfer_id"])
        if self.status == "connected":
            self._cmd_q.put(("control", {"op": "forget", "transfer_id": c["transfer_id"]}))
        return {"ok": True}

    def _record_history(self, ts: T.TransferState, direction: str):
        self._record_history_snap(T.snapshot(ts), direction)

    def _record_history_snap(self, snap: dict, direction: str):
        files = snap.get("files") or []
        delivered = [f for f in files if f.get("status") == "done"]
        turned = [f for f in files if f.get("status") == "turned"]
        status = snap.get("status", "error")
        if status == "complete" and turned:
            status = "partial"
        if status == "error":
            status = "unfinished"
        entry = {
            "time": time.time(), "direction": direction,
            "peer": self.peer.get("fingerprint", ""),
            "files": [f.get("name", "") for f in files],
            "file_count": len(files), "delivered": len(delivered), "turned": len(turned),
            "size": sum(f.get("size", 0) for f in delivered),
            "status": status, "resumed": bool(snap.get("resumed")),
            "integrity": status == "complete",
        }
        self.history.append(entry)
        self.events.emit("history_update", entry)

    def _on_disconnect(self):
        if self.status == "idle":
            return
        self._running = False
        self.peer = {}
        try:
            if self._sock:
                self._sock.close()
        except OSError:
            pass
        self._sock = None
        self._session = None
        self.events.emit("disconnected", {})
        # A host keeps its listener open, so go back to waiting for the next
        # peer instead of claiming to listen while nothing accepts.
        if self.mode == "host" and self._host_handle is not None:
            self._running = False
            self._set_status("hosting")
            threading.Thread(target=self._await_peer, daemon=True).start()
        else:
            self._set_status("idle")

    def disconnect(self) -> dict:
        self._running = False
        for s in (self._sock, self._pending_sock):
            try:
                if s:
                    s.close()
            except Exception:
                pass
        self._pending_sock = None
        if self._host_handle:
            transport.close_host(self._host_handle)
            self._host_handle = None
        self.peer = {}
        self.connection_code = ""
        self.status = "idle"
        self.mode = ""
        self._set_status("idle")
        return {"ok": True}

    # -- local network --------------------------------------------------------
    def start_lan(self, **kw) -> None:
        """Start beacons and the local-connection listener (the app does this at
        launch; tests pass their own ports and targets)."""
        if self.lan:
            return
        self.lan = lan.LanService(
            on_connection=self._lan_incoming,
            busy=lambda: self.status not in ("idle", "hosting"),
            visible=bool(self.config["lan_visible"]), **kw).start()

    def stop_lan(self) -> None:
        if self.lan:
            self.lan.stop()
            self.lan = None

    def set_lan_visible(self, visible: bool) -> None:
        if self.lan:
            self.lan.set_visible(visible)

    def lan_state(self) -> dict:
        svc = self.lan
        req = self._lan_request
        return {
            "running": bool(svc), "available": bool(svc and svc.available),
            "error": svc.error if svc else "", "visible": bool(svc and svc.visible),
            "name": svc.name if svc else lan.device_name(),
            "peers": svc.peers() if svc else [],
            "request": ({k: req[k] for k in ("name", "ip", "safety")} if req else None),
        }

    def lan_connect(self, peer_id: str) -> dict:
        """Ask a computer from the local list to connect. It shows its person
        an Accept / Decline prompt; both screens show the same safety number."""
        if not self.lan:
            return {"ok": False, "error": "the local network list isn't running"}
        peer = self.lan.find(str(peer_id or ""))
        if not peer:
            return {"ok": False, "error": "that computer isn't on the list any more"}
        if self.status not in ("idle", "hosting"):
            return {"ok": False, "error": "already connected"}
        if self.status == "hosting":
            self.disconnect()          # one link at a time: stop handing out the code
        self.mode = "join"
        self._set_status("connecting")
        threading.Thread(target=self._lan_dial, args=(peer,), daemon=True).start()
        return {"ok": True}

    def _lan_dial(self, peer: dict):
        name = peer["name"]
        conn = None
        try:
            self.events.emit("handshake_step", {"step": "reaching " + name})
            try:
                conn = socket.create_connection((peer["ip"], int(peer["port"])), timeout=6)
            except OSError:
                raise ConnectionError(
                    f"couldn't reach {name}. Windows Firewall on that computer may be blocking "
                    "Acheron Transfer: allow it on Private networks there.") from None
            self._pending_sock = conn
            session = transport.initiate_handshake(conn, lan.LAN_SECRET, CIPHER_CHACHA)
            p.send_control(conn, session, {"op": "lan_hello", "name": self.lan.name if self.lan else lan.device_name()})
            self.events.emit("lan_waiting", {"name": name, "safety": session.safety_number})
            conn.settimeout(10)
            end = time.time() + LAN_PROMPT + 10
            answer = None
            while time.time() < end and self.status == "connecting":
                r, _, _ = select.select([conn], [], [], 0.5)
                if not r:
                    continue
                ftype, body = p.recv_frame(conn, session)
                if ftype == p.T_CONTROL:
                    answer = json.loads(body.decode("utf-8")).get("op")
                    break
            if self.status != "connecting":
                raise ConnectionError("cancelled")
            if answer != "lan_accept":
                raise ConnectionError(f"{name} declined" if answer == "lan_decline"
                                      else f"{name} didn't answer")
            conn.settimeout(None)
            self._pending_sock = None
            self._begin_session(conn, session, {"ip": peer["ip"], "name": name, "local": True})
        except Exception as exc:  # noqa: BLE001
            self._pending_sock = None
            if conn:
                try:
                    conn.close()
                except OSError:
                    pass
            if self.status == "connecting":
                self.status = "idle"
                self.mode = ""
                self._set_status("idle")
                self.events.emit("connect_failed", {"error": _describe(exc)})

    def _lan_incoming(self, conn, addr):
        """Someone on the local network clicked this computer."""
        if self.status not in ("idle", "hosting") or self._lan_request:
            conn.close()
            return
        try:
            session = transport.respond_handshake(conn, lan.LAN_SECRET, CIPHER_CHACHA)
            conn.settimeout(10)
            ftype, body = p.recv_frame(conn, session)
            hello = json.loads(body.decode("utf-8")) if ftype == p.T_CONTROL else {}
            if hello.get("op") != "lan_hello":
                raise ConnectionError("not a connection request")
        except Exception:  # noqa: BLE001
            try:
                conn.close()
            except OSError:
                pass
            return
        name = "".join(c for c in str(hello.get("name") or "") if c.isprintable())[:40] or addr[0]
        req = {"name": name, "ip": addr[0], "safety": session.safety_number}
        self._lan_request = req
        self._lan_decision = None
        self._lan_event.clear()
        self.events.emit("lan_request", req)
        accepted = False
        try:
            end = time.time() + LAN_PROMPT
            while time.time() < end:
                if self._lan_event.wait(timeout=0.5):
                    break
                r, _, _ = select.select([conn], [], [], 0)
                if r:   # the caller gave up (closed the connection)
                    raise ConnectionError("withdrawn")
            accepted = bool(self._lan_decision) and self.status in ("idle", "hosting")
            p.send_control(conn, session, {"op": "lan_accept" if accepted else "lan_decline"})
        except Exception:  # noqa: BLE001
            accepted = False
        finally:
            self._lan_request = None
            self.events.emit("lan_request_closed", {"accepted": accepted})
        if not accepted:
            try:
                conn.close()
            except OSError:
                pass
            return
        if self.status == "hosting":
            # one link at a time: stop handing out the code
            if self._host_handle:
                transport.close_host(self._host_handle)
                self._host_handle = None
            self.connection_code = ""
        conn.settimeout(None)
        self.mode = "host"
        self._begin_session(conn, session, {"ip": addr[0], "name": name, "local": True})

    def respond_lan(self, accept: bool) -> dict:
        if not self._lan_request:
            return {"ok": False, "error": "nobody is asking any more"}
        self._lan_decision = bool(accept)
        self._lan_event.set()
        return {"ok": True}

    def get_events(self, since: int = 0) -> dict:
        evs, last = self.events.since(since)
        return {"events": evs, "last": last}


def _describe(exc: Exception) -> str:
    """A readable message for an error that ended a crossing or a link."""
    if isinstance(exc, socket.timeout):
        return "the other computer stopped answering"
    text = str(exc)
    return text or type(exc).__name__


def _size(n: float) -> str:
    for unit in ("bytes", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit == "bytes" else f"{n:.1f} {unit}"
        n /= 1024


def _recv_frame_polled(sock, session):
    """Read one framed message; returns (type, body) or raises on close.

    Only the *first byte* is read under the caller's short timeout — a single
    recv(1) either yields a byte or times out cleanly, so a timeout can never
    strand a partially-read length header and desync the stream. Once that
    byte arrives, the frame is committed and we block for the rest.
    """
    first = sock.recv(1)  # may raise socket.timeout if idle
    if not first:
        raise ConnectionError("connection closed by peer")
    sock.settimeout(None)
    header = first + p.read_exact(sock, 3)
    (length,) = struct.unpack(">I", header)
    if length == 0 or length > p.MAX_FRAME:
        raise p.ProtocolError(f"illegal frame length {length}")
    ct = p.read_exact(sock, length)
    plaintext = session.decrypt(ct)
    if not plaintext:
        raise p.ProtocolError("empty frame")
    return plaintext[0], plaintext[1:]
