"""Chunked, encrypted, integrity-checked file transfer over a live Session.

Sender:   manifest -> (await accept) -> DATA*/FILE_DONE per file -> complete
Receiver: manifest -> accept/decline -> receive DATA*/FILE_DONE -> verify.

Every byte is already sealed by the Session AEAD; per-file BLAKE2b digests add
end-to-end integrity verification on top.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, List, Optional

from . import protocol as p
from .crypto import Session

ProgressCb = Callable[[dict], None]


@dataclass
class FileSpec:
    path: str
    name: str
    size: int


@dataclass
class TransferState:
    transfer_id: str
    direction: str            # "send" | "recv"
    files: List[dict]
    total_bytes: int
    moved_bytes: int = 0
    status: str = "pending"   # pending|active|complete|declined|error
    started: float = field(default_factory=time.time)
    peer: str = ""
    error: str = ""
    save_dir: str = ""


def new_transfer_id() -> str:
    return uuid.uuid4().hex[:12]


def build_manifest(paths: List[str], transfer_id: str):
    specs, files, total = [], [], 0
    for pth in paths:
        st = os.stat(pth)
        specs.append(FileSpec(path=pth, name=os.path.basename(pth), size=st.st_size))
        files.append({"name": os.path.basename(pth), "size": st.st_size})
        total += st.st_size
    manifest = {"op": "manifest", "transfer_id": transfer_id,
                "files": files, "total": total}
    return specs, manifest


def _safe_name(name: str) -> str:
    """Strip any path components a hostile peer may embed (path traversal guard)."""
    name = name.replace("\\", "/").split("/")[-1]
    name = "".join(c for c in name if c not in '<>:"|?*\x00')
    return name or "unnamed"


def _unique_path(directory: Path, name: str) -> Path:
    target = directory / name
    if not target.exists():
        return target
    stem, suffix = target.stem, target.suffix
    i = 1
    while True:
        cand = directory / f"{stem} ({i}){suffix}"
        if not cand.exists():
            return cand
        i += 1


class _Rate:
    def __init__(self, limit_mbps: float):
        # The setting is in megabits per second; convert to bytes per second.
        self.limit = limit_mbps * 1_000_000 / 8 if limit_mbps > 0 else 0
        self.start = time.time()
        self.sent = 0

    def account(self, n: int) -> None:
        self.sent += n
        if not self.limit:
            return
        expected = self.sent / self.limit
        elapsed = time.time() - self.start
        if expected > elapsed:
            time.sleep(expected - elapsed)


def send_files(sock, session: Session, specs: List[FileSpec], manifest: dict,
               chunk_size: int = 256 * 1024, bandwidth_mbps: float = 0,
               progress: Optional[ProgressCb] = None) -> TransferState:
    ts = TransferState(transfer_id=manifest["transfer_id"], direction="send",
                       files=manifest["files"], total_bytes=manifest["total"],
                       status="pending")
    p.send_control(sock, session, manifest)
    ftype, body = _recv_skip_keepalive(sock, session)
    reply = json.loads(body.decode()) if ftype == p.T_CONTROL else {}
    if reply.get("op") != "accept":
        ts.status = "declined"
        if progress:
            progress(_snap(ts))
        return ts
    ts.status = "active"
    rate = _Rate(bandwidth_mbps)
    last_emit = 0.0
    for idx, spec in enumerate(specs):
        h = hashlib.blake2b(digest_size=32)
        with open(spec.path, "rb") as fh:
            while True:
                chunk = fh.read(chunk_size)
                if not chunk:
                    break
                h.update(chunk)
                p.send_data(sock, session, idx, chunk)
                ts.moved_bytes += len(chunk)
                rate.account(len(chunk))
                now = time.time()
                if progress and now - last_emit > 0.1:
                    last_emit = now
                    progress(_snap(ts))
        p.send_file_done(sock, session, idx, h.digest())
    p.send_control(sock, session, {"op": "complete", "transfer_id": ts.transfer_id})
    ts.status = "complete"
    if progress:
        progress(_snap(ts))
    return ts


def _recv_skip_keepalive(sock, session: Session):
    """recv_frame, transparently discarding idle keepalive pings."""
    while True:
        ftype, body = p.recv_frame(sock, session)
        if ftype != p.T_KEEPALIVE:
            return ftype, body


def recv_manifest(sock, session: Session) -> dict:
    ftype, body = _recv_skip_keepalive(sock, session)
    if ftype != p.T_CONTROL:
        raise p.ProtocolError("expected manifest control frame")
    msg = json.loads(body.decode())
    if msg.get("op") != "manifest":
        raise p.ProtocolError("expected manifest")
    return msg


def recv_files(sock, session: Session, manifest: dict, save_dir: str,
               accept: bool = True, verify: bool = True,
               progress: Optional[ProgressCb] = None) -> TransferState:
    ts = TransferState(transfer_id=manifest["transfer_id"], direction="recv",
                       files=manifest["files"], total_bytes=manifest["total"],
                       save_dir=save_dir)
    if not accept:
        p.send_control(sock, session, {"op": "decline", "transfer_id": ts.transfer_id})
        ts.status = "declined"
        if progress:
            progress(_snap(ts))
        return ts
    p.send_control(sock, session, {"op": "accept", "transfer_id": ts.transfer_id})
    ts.status = "active"
    directory = Path(save_dir)
    directory.mkdir(parents=True, exist_ok=True)
    expected = [(_safe_name(f["name"]), f["size"]) for f in manifest["files"]]
    current_idx = -1
    fh = None
    hasher = None
    final_by_idx: dict[int, Path] = {}
    tmp_path: Optional[Path] = None
    last_emit = 0.0

    def _begin_file(idx: int):
        """Open the temp file for file `idx` (also used for zero-byte files,
        which arrive as a bare FILE_DONE with no DATA frames)."""
        nonlocal fh, hasher, tmp_path, current_idx
        if idx < 0 or idx >= len(expected):
            raise p.ProtocolError(f"peer sent unknown file index {idx}")
        if fh:
            fh.close()
        current_idx = idx
        final = _unique_path(directory, expected[idx][0])
        tmp_path = final.with_suffix(final.suffix + ".alpart")
        final_by_idx[idx] = final
        fh = open(tmp_path, "wb")
        hasher = hashlib.blake2b(digest_size=32)

    try:
        while True:
            ftype, body = p.recv_frame(sock, session)
            if ftype == p.T_DATA:
                idx, chunk = p.parse_data(body)
                if idx != current_idx:
                    _begin_file(idx)
                fh.write(chunk)
                hasher.update(chunk)
                ts.moved_bytes += len(chunk)
                now = time.time()
                if progress and now - last_emit > 0.1:
                    last_emit = now
                    progress(_snap(ts))
            elif ftype == p.T_FILE_DONE:
                idx, digest = p.parse_file_done(body)
                if idx != current_idx or idx not in final_by_idx:
                    _begin_file(idx)  # zero-byte file: create it now
                fh.close()
                fh = None
                if verify and hasher.digest() != digest:
                    ts.status = "error"
                    ts.error = f"integrity check failed for {expected[idx][0]}"
                    if tmp_path and tmp_path.exists():
                        tmp_path.unlink()
                    if progress:
                        progress(_snap(ts))
                    return ts
                # commit temp -> final
                if tmp_path and tmp_path.exists():
                    os.replace(tmp_path, final_by_idx[idx])
                current_idx = -1
                hasher = None
                tmp_path = None
            elif ftype == p.T_CONTROL:
                msg = json.loads(body.decode())
                if msg.get("op") == "complete":
                    break
            elif ftype == p.T_KEEPALIVE:
                continue
        ts.status = "complete"
        if progress:
            progress(_snap(ts))
        return ts
    finally:
        if fh:
            fh.close()


def _snap(ts: TransferState) -> dict:
    elapsed = max(time.time() - ts.started, 1e-6)
    speed = ts.moved_bytes / elapsed
    remaining = ts.total_bytes - ts.moved_bytes
    eta = remaining / speed if speed > 0 else 0
    pct = (ts.moved_bytes / ts.total_bytes * 100) if ts.total_bytes else 100.0
    return {
        "transfer_id": ts.transfer_id, "direction": ts.direction,
        "status": ts.status, "files": ts.files, "total_bytes": ts.total_bytes,
        "moved_bytes": ts.moved_bytes, "percent": round(pct, 1),
        "speed_bps": speed, "eta_seconds": round(eta, 1),
        "peer": ts.peer, "error": ts.error, "save_dir": ts.save_dir,
    }
