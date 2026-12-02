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
import queue
import socket
import struct
import threading
import time
from dataclasses import dataclass, field
from typing import List, Optional

from . import protocol as p
from . import transfer as T
from . import transport
from .connection_code import ConnectionCode
from .config import Config
from .crypto import Session

# Idle keepalive interval. NAT routers silently drop idle TCP mappings (often
# after 60-300s); a periodic encrypted ping keeps the tunnel alive and lets us
# detect a dead peer instead of discovering it on the next transfer attempt.
KEEPALIVE_INTERVAL = 20.0


@dataclass
class _Events:
    lock: threading.Lock = field(default_factory=threading.Lock)
    items: list = field(default_factory=list)
    seq: int = 0

    def emit(self, etype: str, data: dict):
        with self.lock:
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

    # -- state snapshot -------------------------------------------------------
    def state(self) -> dict:
        return {
            "status": self.status, "mode": self.mode, "peer": self.peer,
            "cipher": self.cipher, "connection_code": self.connection_code,
            "local_fingerprint": self.local_fingerprint,
            "public_ip": self.public_ip, "port": self.port,
            "settings": self.config.values, "history": self.history[-100:],
            "device_name": self.device_name,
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
        try:
            conn, session, addr = transport.accept_peer(self._host_handle)
        except Exception as exc:  # noqa: BLE001
            if self.status == "hosting":
                self.events.emit("log", {"msg": f"host stopped: {exc}"})
            return
        self._begin_session(conn, session, {"ip": addr[0]})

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
        self._sock = conn
        self._session = session
        self.peer = {"ip": peer.get("ip", ""),
                     "fingerprint": session.peer_fingerprint,
                     "name": "peer"}
        self.cipher = session.cipher_name
        self._set_status("connected")
        self._running = True
        self._worker = threading.Thread(target=self._run_worker, daemon=True)
        self._worker.start()

    def _run_worker(self):
        sock = self._sock
        assert sock is not None
        last_keepalive = time.time()
        while self._running:
            # 1) outbound command?
            try:
                cmd = self._cmd_q.get_nowait()
            except queue.Empty:
                cmd = None
            if cmd is not None:
                if cmd[0] == "send":
                    self._do_send(cmd[1], cmd[2])
                    last_keepalive = time.time()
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
            ftype, body = first
            if ftype == p.T_CONTROL:
                try:
                    msg = json.loads(body.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    self.events.emit("log", {"msg": "ignored malformed control frame"})
                    continue
                if msg.get("op") == "manifest" and isinstance(msg.get("files"), list):
                    self._handle_incoming(msg)

    def _do_send(self, paths: List[str], transfer_id: str):
        cfg = self.config
        try:
            specs, manifest = T.build_manifest(paths, transfer_id)
        except OSError as exc:
            self.events.emit("transfer_progress", {
                "transfer_id": transfer_id, "direction": "send",
                "status": "error", "error": f"cannot read file: {exc}"})
            return
        self._set_status("transferring")
        self.events.emit("transfer_progress", {
            "transfer_id": manifest["transfer_id"], "direction": "send",
            "status": "pending", "percent": 0, "files": manifest["files"],
            "total_bytes": manifest["total"], "moved_bytes": 0})
        self._sock.settimeout(None)
        # Clamp so a bad setting can never exceed the protocol frame cap.
        chunk_size = min(max(int(cfg["chunk_size_kb"]), 4), 4096) * 1024
        try:
            ts = T.send_files(
                self._sock, self._session, specs, manifest,
                chunk_size=chunk_size,
                bandwidth_mbps=float(cfg["bandwidth_limit_mbps"]),
                progress=lambda s: self.events.emit("transfer_progress", s))
        except (ConnectionError, OSError, p.ProtocolError) as exc:
            self.events.emit("transfer_progress", {"status": "error",
                             "error": str(exc), "direction": "send"})
            self._on_disconnect()
            return
        self._record_history(ts, "send")
        self._set_status("connected")

    def _handle_incoming(self, manifest: dict):
        cfg = self.config
        auto = bool(cfg["auto_accept_paired"]) or not bool(cfg["require_confirmation"])
        self.events.emit("incoming_request", {
            "transfer_id": manifest["transfer_id"], "files": manifest["files"],
            "total": manifest["total"], "peer": self.peer, "auto": auto})
        if auto:
            decision = True
        else:
            self._incoming_decision = None
            self._incoming_event.clear()
            self._incoming_event.wait(timeout=120)
            decision = bool(self._incoming_decision)
        if decision:
            self._set_status("transferring")
        self._sock.settimeout(None)
        try:
            ts = T.recv_files(
                self._sock, self._session, manifest,
                save_dir=cfg["download_dir"], accept=decision,
                verify=bool(cfg["verify_integrity"]),
                progress=lambda s: self.events.emit("transfer_progress", s))
        except (ConnectionError, OSError, p.ProtocolError) as exc:
            self.events.emit("transfer_progress", {"status": "error",
                             "error": str(exc), "direction": "recv"})
            self._on_disconnect()
            return
        if decision:
            self._record_history(ts, "recv")
        self._set_status("connected")

    def respond_incoming(self, accept: bool) -> dict:
        self._incoming_decision = accept
        self._incoming_event.set()
        return {"ok": True}

    def send_files(self, paths: List[str]) -> dict:
        if self.status not in ("connected", "transferring"):
            return {"ok": False, "error": "not connected"}
        if not paths:
            return {"ok": False, "error": "no files selected"}
        tid = T.new_transfer_id()
        self._cmd_q.put(("send", paths, tid))
        return {"ok": True, "transfer_id": tid}

    def _record_history(self, ts: T.TransferState, direction: str):
        entry = {
            "time": time.time(), "direction": direction,
            "peer": self.peer.get("fingerprint", ""),
            "files": [f["name"] for f in ts.files],
            "file_count": len(ts.files), "size": ts.total_bytes,
            "status": ts.status, "integrity": ts.status == "complete",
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
            self._set_status("hosting")
            threading.Thread(target=self._await_peer, daemon=True).start()
        else:
            self._set_status("idle")

    def disconnect(self) -> dict:
        self._running = False
        try:
            if self._sock:
                self._sock.close()
        except Exception:
            pass
        if self._host_handle:
            transport.close_host(self._host_handle)
            self._host_handle = None
        self.peer = {}
        self.connection_code = ""
        self.status = "idle"
        self.mode = ""
        self._set_status("idle")
        return {"ok": True}

    def get_events(self, since: int = 0) -> dict:
        evs, last = self.events.since(since)
        return {"events": evs, "last": last}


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
