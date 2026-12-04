"""Chunked, encrypted, integrity-checked file transfer ("a crossing") over a live Session.

Every file is one "soul". The sender owns the order of the line and decides
what happens; the receiver can ask for changes. Both sides can, at any time:

* pause / resume the crossing,
* turn back one file (skip it), or cancel everything still waiting,
* reorder the files still waiting,
* (sender only) add more files to the back of the line.

A crossing that stops part way (the app closed, the link dropped) can be
finished later: files already delivered are skipped and the half-sent file
continues from where it stopped (the receiver keeps it as a ``.alpart`` file).

Wire flow (all control messages are JSON CONTROL frames)::

    sender                              receiver
    manifest {files, resume?}   ->
                                <-      accept {have: {idx: bytes}} | decline
    file_start {idx, offset}    ->
    DATA* / FILE_DONE           ->
    paused / order / skipped /  ->      (sender announces every change)
    add_files / cancelled
                                <-      request {action: pause|resume|cancel|skip|order}
    complete                    ->

Every byte is already sealed by the Session AEAD; per-file BLAKE2b digests add
end-to-end integrity verification on top. The receiver answers each finished
file with ``file_ok`` or ``file_failed``; a failed file is sent once more, then
turned back, and only confirmed files count as delivered.
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import select
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Optional

from . import protocol as p
from .crypto import Session

ProgressCb = Callable[[dict], None]
JournalCb = Callable[[str, dict], None]

POLL = 0.2   # seconds to wait for a frame while idle or paused
KEEPALIVE_EVERY = 10.0   # ping the peer after this long without sending anything
DEAD_AFTER = 45.0        # this long without hearing anything means the link is gone
ACCEPT_WAIT = 150.0      # longest a sender waits for "accept" (the prompt times out at 120 s)
SOCKET_TIMEOUT = 60.0    # a send that can't move for this long means the peer is gone
MANIFEST_PAGE = 5000     # file entries per control frame (frames are capped at 8 MB)

# What this side understands, exchanged in the manifest and in "accept":
#   acks       the receiver confirms each file (file_ok / file_failed); the
#              sender only counts a file as delivered after file_ok
#   keepalive  this side pings during a crossing, so silence means a dead link
CAPS = ["acks", "keepalive"]


@dataclass
class FileSpec:
    path: str
    name: str
    size: int
    rel: str = ""          # relative path inside a picked folder ("Photos/a.jpg"), else ""


@dataclass
class TransferState:
    transfer_id: str
    direction: str            # "send" | "recv"
    files: List[dict]         # [{name, size, rel, done, status}] status: wait|pass|done|turned
    total_bytes: int = 0
    moved_bytes: int = 0
    status: str = "pending"   # pending|active|paused|complete|cancelled|declined|error
    order: List[int] = field(default_factory=list)   # indexes still waiting, in line order
    current: int = -1
    started: float = field(default_factory=time.time)
    peer: str = ""
    error: str = ""
    save_dir: str = ""
    resumed: bool = False
    speed: float = 0.0
    peer_manifest: Optional[dict] = None   # set when the sender yielded to the peer's offer


class Controls:
    """Thread-safe inbox of user actions for the running crossing.

    The UI thread calls these; the transfer loop applies them between chunks,
    so only the transfer thread ever writes to the socket."""

    def __init__(self):
        self.q: "queue.Queue" = queue.Queue()

    def put(self, action: str, **kw):
        self.q.put(dict(kw, action=action))

    def drain(self):
        out = []
        while True:
            try:
                out.append(self.q.get_nowait())
            except queue.Empty:
                return out


def new_transfer_id() -> str:
    return uuid.uuid4().hex[:12]


def spec_from_path(pth: str, rel: str = "") -> FileSpec:
    st = os.stat(pth)
    return FileSpec(path=pth, name=os.path.basename(pth), size=st.st_size, rel=rel)


def specs_from_folder(folder: str) -> List[FileSpec]:
    """Every file inside a folder (subfolders too), each with its path relative
    to the folder's parent so the receiver can rebuild the same layout."""
    folder = os.path.abspath(folder)
    top = os.path.basename(folder.rstrip("\\/")) or "folder"
    out: List[FileSpec] = []
    for root, dirs, files in os.walk(folder):
        dirs.sort()
        for fn in sorted(files):
            full = os.path.join(root, fn)
            if not os.path.isfile(full):
                continue
            inner = os.path.relpath(full, folder).replace("\\", "/")
            try:
                out.append(spec_from_path(full, rel=f"{top}/{inner}"))
            except OSError:
                continue
    return out


def _entry(spec: FileSpec) -> dict:
    e = {"name": spec.name, "size": spec.size}
    if spec.rel:
        e["rel"] = spec.rel
    return e


def build_manifest(paths, transfer_id: str):
    """paths: plain file paths or FileSpec objects."""
    specs = [s if isinstance(s, FileSpec) else spec_from_path(s) for s in paths]
    files = [_entry(s) for s in specs]
    manifest = {"op": "manifest", "transfer_id": transfer_id,
                "files": files, "total": sum(s.size for s in specs)}
    return specs, manifest


def _safe_name(name: str) -> str:
    """Strip any path components a hostile peer may embed (path traversal guard)."""
    name = name.replace("\\", "/").split("/")[-1]
    name = "".join(c for c in name if c not in '<>:"|?*\x00')
    name = name.strip(" .")
    return name or "unnamed"


def _safe_rel(rel: str) -> List[str]:
    """Folder parts of a relative path, each cleaned; never escapes the download folder."""
    parts = [x for x in str(rel or "").replace("\\", "/").split("/")[:-1]]
    out = []
    for part in parts:
        part = "".join(c for c in part if c not in '<>:"|?*\x00').strip(" .")
        if part and part not in (".", ".."):
            out.append(part)
    return out[:16]


def _unique_path(directory: Path, name: str) -> Path:
    target = directory / name
    if not target.exists() and not target.with_suffix(target.suffix + ".alpart").exists():
        return target
    stem, suffix = target.stem, target.suffix
    i = 1
    while True:
        cand = directory / f"{stem} ({i}){suffix}"
        if not cand.exists() and not cand.with_suffix(cand.suffix + ".alpart").exists():
            return cand
        i += 1


class _Rate:
    """Bandwidth limit (megabits per second) plus a smoothed speed reading."""

    def __init__(self, limit_mbps: float):
        self.limit = limit_mbps * 1_000_000 / 8 if limit_mbps > 0 else 0
        self.reset()
        self.speed = 0.0
        self._win_t = time.time()
        self._win_n = 0

    def reset(self):
        self.start = time.time()
        self.sent = 0

    def account(self, n: int) -> None:
        self.sent += n
        self._win_n += n
        now = time.time()
        if now - self._win_t >= 0.5:
            inst = self._win_n / (now - self._win_t)
            self.speed = inst if not self.speed else self.speed * 0.6 + inst * 0.4
            self._win_t, self._win_n = now, 0
        if not self.limit:
            return
        expected = self.sent / self.limit
        elapsed = time.time() - self.start
        if expected > elapsed:
            time.sleep(min(expected - elapsed, 1.0))

    def idle(self):
        self.speed = 0.0
        self._win_t, self._win_n = time.time(), 0
        self.reset()


def _readable(sock, timeout: float) -> bool:
    try:
        r, _, _ = select.select([sock], [], [], timeout)
    except (OSError, ValueError):
        raise ConnectionError("socket closed")
    return bool(r)


def _recv_skip_keepalive(sock, session: Session):
    """recv_frame, transparently discarding idle keepalive pings."""
    while True:
        ftype, body = p.recv_frame(sock, session)
        if ftype != p.T_KEEPALIVE:
            return ftype, body


def _control(body: bytes) -> dict:
    try:
        msg = json.loads(body.decode("utf-8"))
        return msg if isinstance(msg, dict) else {}
    except (ValueError, UnicodeDecodeError):
        return {}


def _hash_prefix(path: str, nbytes: int, chunk: int = 1024 * 1024, busy=None):
    """BLAKE2b state over the first nbytes of a file (to continue a resumed file).

    busy() is called about once a second: hashing a big kept piece can take
    minutes, and the peer must keep hearing from us meanwhile."""
    h = hashlib.blake2b(digest_size=32)
    left = nbytes
    last = time.time()
    with open(path, "rb") as fh:
        while left > 0:
            b = fh.read(min(chunk, left))
            if not b:
                break
            h.update(b)
            left -= len(b)
            if busy and time.time() - last >= 1.0:
                busy()
                last = time.time()
    return h, nbytes - left


# --------------------------------------------------------------------------- #
# Link health (shared by both sides)
# --------------------------------------------------------------------------- #
class _Link:
    """Tracks when we last heard from / spoke to the peer during a crossing.

    Both sides send a keepalive whenever they've been quiet for KEEPALIVE_EVERY
    (a paused crossing, a long accept prompt, a receiver that only listens), so
    silence longer than DEAD_AFTER means the link is gone, not just idle."""

    def __init__(self, sock, session: Session, watch: bool):
        self.sock, self.session = sock, session
        self.watch = watch          # only when the peer is known to send keepalives
        now = time.time()
        self.last_rx = now
        self.last_tx = now

    def send_control(self, obj: dict):
        p.send_control(self.sock, self.session, obj)
        self.last_tx = time.time()

    def sent(self):
        self.last_tx = time.time()

    def heard(self):
        self.last_rx = time.time()

    def busy(self):
        """We're working (not reading): keep the peer informed, and don't count
        our own busy time as the peer's silence."""
        now = time.time()
        if now - self.last_tx >= KEEPALIVE_EVERY:
            p.send_frame(self.sock, self.session, p.T_KEEPALIVE, b"")
            self.last_tx = now
        self.last_rx = now

    def tick(self):
        now = time.time()
        if now - self.last_tx >= KEEPALIVE_EVERY:
            p.send_frame(self.sock, self.session, p.T_KEEPALIVE, b"")
            self.last_tx = now
        if self.watch and now - self.last_rx > DEAD_AFTER:
            raise ConnectionError("the other computer stopped answering")

    def recv(self):
        """Next non-keepalive frame (caller checked the socket is readable)."""
        while True:
            ftype, body = p.recv_frame(self.sock, self.session)
            self.heard()
            if ftype != p.T_KEEPALIVE:
                return ftype, body
            if not _readable(self.sock, 0):
                return None, b""


def _pages(entries: list, size: Optional[int] = None):
    size = size or MANIFEST_PAGE
    for i in range(0, len(entries), size):
        yield i, entries[i:i + size]


# --------------------------------------------------------------------------- #
# Sender
# --------------------------------------------------------------------------- #
def send_files(sock, session: Session, specs: List[FileSpec], manifest: dict,
               chunk_size: int = 256 * 1024, bandwidth_mbps: float = 0,
               progress: Optional[ProgressCb] = None,
               controls: Optional[Controls] = None,
               already_done: Optional[List[int]] = None,
               journal: Optional[JournalCb] = None,
               yield_to_peer: bool = False) -> TransferState:
    """Run one crossing as the sender.

    already_done: indexes delivered in an earlier, interrupted run of this same
    crossing (resume). They are announced in the manifest and skipped.

    yield_to_peer: if the peer offers its own crossing while we wait for an
    answer (both pressed Send at once), step aside: return status "yielded"
    with the peer's manifest in ``peer_manifest`` so the caller can receive
    first and send afterwards. Exactly one side of a link yields."""
    controls = controls or Controls()
    done_before = set(already_done or [])
    files = [dict(_entry(s), done=(s.size if i in done_before else 0),
                  status=("done" if i in done_before else "wait"))
             for i, s in enumerate(specs)]
    ts = TransferState(transfer_id=manifest["transfer_id"], direction="send", files=files,
                       order=[i for i in range(len(specs)) if i not in done_before],
                       resumed=bool(done_before))
    specs = list(specs)
    entries = list(manifest.get("files") or [_entry(s) for s in specs])
    wire = dict(manifest, files=entries[:MANIFEST_PAGE], file_count=len(entries), caps=CAPS)
    if done_before:
        wire.update(resume=True, delivered=sorted(done_before))
    link = _Link(sock, session, watch=False)
    link.send_control(wire)
    _emit(ts, progress, force=True)

    # wait for accept / decline (local cancel still works while waiting)
    deadline = time.time() + ACCEPT_WAIT
    while True:
        for c in controls.drain():
            if c["action"] == "cancel":
                link.send_control({"op": "cancelled", "transfer_id": ts.transfer_id})
                ts.status = "cancelled"
                _emit(ts, progress, force=True)
                return ts
        if time.time() > deadline:
            raise ConnectionError("the other computer never answered the offer")
        if not _readable(sock, POLL):
            continue
        ftype, body = link.recv()
        if ftype != p.T_CONTROL:
            continue
        reply = _control(body)
        op = reply.get("op")
        if op in ("accept", "decline"):
            break
        if op == "manifest" and isinstance(reply.get("files"), list):
            if yield_to_peer:
                ts.status = "yielded"
                ts.peer_manifest = reply
                return ts
            # the other side yields to us: it will answer our offer first
    if reply.get("op") != "accept":
        ts.status = "declined"
        _emit(ts, progress, force=True)
        return ts

    acks = "acks" in (reply.get("caps") or []) or bool(reply.get("acks"))
    link.watch = acks           # receivers that confirm files also send keepalives

    have: Dict[int, int] = {}
    for k, v in (reply.get("have") or {}).items():
        try:
            idx, n = int(k), int(v)
        except (TypeError, ValueError):
            continue
        if 0 <= idx < len(specs) and 0 < n < specs[idx].size:
            have[idx] = n
    ts.status = "active"
    rate = _Rate(bandwidth_mbps)
    fh = None
    hasher = None
    last_emit = 0.0
    awaiting: set = set()           # sent, waiting for the receiver to confirm
    retries: Dict[int, int] = {}
    if journal:
        journal("start", {"transfer_id": ts.transfer_id,
                          "files": [{"path": s.path, "name": s.name, "size": s.size, "rel": s.rel} for s in specs],
                          "done": sorted(done_before)})

    def announce(obj):
        link.send_control(dict(obj, transfer_id=ts.transfer_id))

    # the rest of a very long list follows in pages (one frame is capped at 8 MB)
    for start, page in _pages(entries):
        if start:
            announce({"op": "add_files", "start": start, "files": page})

    def close_current():
        nonlocal fh, hasher
        if fh:
            fh.close()
        fh, hasher = None, None

    def turn_back(idx: int, note: str = ""):
        f = ts.files[idx]
        if f["status"] not in ("wait", "pass"):
            return
        if idx == ts.current:
            close_current()
            ts.current = -1
        f["status"] = "turned"
        if note:
            f["note"] = note
        if idx in ts.order:
            ts.order.remove(idx)
        announce({"op": "skipped", "idx": idx})

    def confirmed(idx: int):
        if idx not in awaiting:
            return
        awaiting.discard(idx)
        if journal:
            journal("done", {"transfer_id": ts.transfer_id, "idx": idx})

    def failed(idx: int):
        """The receiver's copy didn't match: send it once more, then give up on it."""
        if idx not in awaiting:
            return
        awaiting.discard(idx)
        f = ts.files[idx]
        if retries.get(idx, 0) < 1:
            retries[idx] = retries.get(idx, 0) + 1
            f["status"], f["done"] = "wait", 0
            f["note"] = "failed its check, sending again"
            ts.order.insert(0, idx)          # the receiver moves it to the front too
        else:
            f["status"] = "pass"
            turn_back(idx, note="failed its check twice")

    def apply(c: dict) -> Optional[str]:
        a = c.get("action")
        if a == "pause" and ts.status == "active":
            ts.status = "paused"
            rate.idle()
            announce({"op": "paused", "value": True})
        elif a == "resume" and ts.status == "paused":
            ts.status = "active"
            rate.reset()
            announce({"op": "paused", "value": False})
        elif a == "skip":
            try:
                turn_back(int(c.get("idx")))
            except (TypeError, ValueError, IndexError):
                pass
        elif a == "order":
            # files named in the new order go first, in that order; anything the
            # requester did not know about yet (just added) keeps its place after
            new = []
            for i in (c.get("order") or []):
                try:
                    i = int(i)
                except (TypeError, ValueError):
                    continue
                if i in ts.order and i not in new:
                    new.append(i)
            new += [i for i in ts.order if i not in new]
            if new != ts.order:
                ts.order = new
                announce({"op": "order", "order": new})
        elif a == "add":
            add = [s for s in (c.get("specs") or []) if isinstance(s, FileSpec)]
            if add:
                start = len(specs)
                specs.extend(add)
                for s in add:
                    ts.files.append(dict(_entry(s), done=0, status="wait"))
                ts.order.extend(range(start, len(specs)))
                for off, page in _pages([_entry(s) for s in add]):
                    announce({"op": "add_files", "start": start + off, "files": page})
                if journal:
                    journal("add", {"transfer_id": ts.transfer_id,
                                    "files": [{"path": s.path, "name": s.name, "size": s.size, "rel": s.rel} for s in add]})
        elif a == "cancel":
            return "cancel"
        return None

    try:
        while True:
            changed = False
            for c in controls.drain():
                changed = True
                if apply(c) == "cancel":
                    for i in list(ts.order) + ([ts.current] if ts.current >= 0 else []):
                        if ts.files[i]["status"] in ("wait", "pass"):
                            ts.files[i]["status"] = "turned"
                    close_current()
                    ts.order, ts.current = [], -1
                    announce({"op": "cancelled"})
                    ts.status = "cancelled"
                    _emit(ts, progress, force=True)
                    if journal:
                        journal("end", {"transfer_id": ts.transfer_id})
                    return ts
            link.tick()
            # peer messages (non-blocking; block briefly when there is nothing to send)
            idle = ts.status == "paused" or (ts.current < 0 and not ts.order)
            wait = POLL if idle else 0
            while _readable(sock, wait):
                ftype, body = link.recv()
                wait = 0
                if ftype != p.T_CONTROL:
                    continue
                msg = _control(body)
                op = msg.get("op")
                if op == "request" and msg.get("action") in ("pause", "resume", "cancel", "skip", "order"):
                    controls.put(msg["action"], idx=msg.get("idx"), order=msg.get("order"))
                    changed = True
                elif op in ("file_ok", "file_failed"):
                    try:
                        idx = int(msg.get("idx"))
                    except (TypeError, ValueError):
                        continue
                    (confirmed if op == "file_ok" else failed)(idx)
                    changed = True
            if changed:
                _emit(ts, progress, force=True)
                continue
            if ts.status == "paused":
                continue

            if ts.current < 0:
                if not ts.order:
                    if awaiting:
                        continue        # last files are still being checked
                    break
                idx = ts.order.pop(0)
                spec = specs[idx]
                offset = have.pop(idx, 0)
                try:
                    if offset:
                        hasher, offset = _hash_prefix(spec.path, offset, busy=link.busy)
                        link.busy()
                    else:
                        hasher = hashlib.blake2b(digest_size=32)
                    fh = open(spec.path, "rb")
                    fh.seek(offset)
                except OSError:
                    # the file vanished or is locked: turn it back and carry on
                    ts.current = idx
                    ts.files[idx]["status"] = "pass"
                    turn_back(idx, note="could not be read")
                    continue
                ts.current = idx
                f = ts.files[idx]
                f["status"], f["done"] = "pass", offset
                announce({"op": "file_start", "idx": idx, "offset": offset})
                _emit(ts, progress, force=True)

            idx = ts.current
            left = specs[idx].size - ts.files[idx]["done"]
            chunk = fh.read(min(chunk_size, left)) if left > 0 else b""
            if chunk:
                hasher.update(chunk)
                p.send_data(sock, session, idx, chunk)
                link.sent()
                ts.files[idx]["done"] += len(chunk)
                rate.account(len(chunk))
                ts.speed = rate.speed
            elif left > 0:
                # the file got shorter since it was listed: don't send half of it
                turn_back(idx, note="changed while sending")
                _emit(ts, progress, force=True)
                continue
            else:
                p.send_file_done(sock, session, idx, hasher.digest())
                link.sent()
                close_current()
                ts.files[idx]["status"] = "done"
                ts.files[idx]["done"] = ts.files[idx]["size"]
                ts.files[idx].pop("note", None)
                ts.current = -1
                if acks:
                    awaiting.add(idx)
                elif journal:
                    journal("done", {"transfer_id": ts.transfer_id, "idx": idx})
                _emit(ts, progress, force=True)
                continue
            now = time.time()
            if now - last_emit > 0.1:
                last_emit = now
                _emit(ts, progress)
    finally:
        close_current()

    announce({"op": "complete"})
    ts.status = "complete"
    _emit(ts, progress, force=True)
    if journal:
        journal("end", {"transfer_id": ts.transfer_id})
    return ts


# --------------------------------------------------------------------------- #
# Receiver
# --------------------------------------------------------------------------- #
def recv_manifest(sock, session: Session) -> dict:
    ftype, body = _recv_skip_keepalive(sock, session)
    if ftype != p.T_CONTROL:
        raise p.ProtocolError("expected manifest control frame")
    msg = _control(body)
    if msg.get("op") != "manifest":
        raise p.ProtocolError("expected manifest")
    return msg


def recv_files(sock, session: Session, manifest: dict, save_dir: str,
               accept: bool = True, verify: bool = True,
               progress: Optional[ProgressCb] = None,
               controls: Optional[Controls] = None,
               partials: Optional[Dict[int, str]] = None,
               journal: Optional[JournalCb] = None) -> TransferState:
    """Run one crossing as the receiver.

    partials: for a resumed crossing, {file index: path of the kept .alpart}."""
    controls = controls or Controls()
    caps = manifest.get("caps") or []
    acks = "acks" in caps               # the sender waits for file_ok / file_failed
    mfiles = [f for f in manifest.get("files", []) if isinstance(f, dict)]
    delivered = set(int(i) for i in (manifest.get("delivered") or []) if str(i).isdigit())

    def entry(i: int, f: dict) -> dict:
        size = max(0, int(f.get("size", 0) or 0))
        return {"name": _safe_name(f.get("name", "")), "size": size,
                "rel": str(f.get("rel") or ""),
                "done": (size if i in delivered else 0),
                "status": ("done" if i in delivered else "wait")}

    files = [entry(i, f) for i, f in enumerate(mfiles)]
    ts = TransferState(transfer_id=manifest["transfer_id"], direction="recv", files=files,
                       order=[i for i in range(len(files)) if i not in delivered],
                       save_dir=save_dir, resumed=bool(delivered or manifest.get("resume")))
    link = _Link(sock, session, watch="keepalive" in caps)
    if not accept:
        link.send_control({"op": "decline", "transfer_id": ts.transfer_id})
        ts.status = "declined"
        _emit(ts, progress, force=True)
        return ts

    directory = Path(save_dir)
    directory.mkdir(parents=True, exist_ok=True)
    partials = {int(k): v for k, v in (partials or {}).items()}
    have = {}
    for idx, pth in partials.items():
        try:
            n = os.path.getsize(pth)
        except OSError:
            continue
        if 0 <= idx < len(files) and 0 < n < files[idx]["size"]:
            have[str(idx)] = n
    link.send_control({"op": "accept", "transfer_id": ts.transfer_id, "have": have, "caps": CAPS})
    ts.status = "active"
    if journal:
        journal("start", {"transfer_id": ts.transfer_id, "save_dir": save_dir,
                          "partials": {k: v for k, v in partials.items()}})

    fh = None
    hasher = None
    tmp_path: Optional[Path] = None
    final_by_idx: Dict[int, Path] = {}
    rate = _Rate(0)
    last_emit = 0.0

    def target_for(idx: int) -> Path:
        f = files[idx]
        folder = directory.joinpath(*_safe_rel(f["rel"])) if f["rel"] else directory
        folder.mkdir(parents=True, exist_ok=True)
        return _unique_path(folder, f["name"])

    def close_current(delete: bool):
        nonlocal fh, hasher, tmp_path
        if fh:
            fh.close()
        if delete and tmp_path is not None:
            try:
                tmp_path.unlink()
            except OSError:
                pass
            if journal and ts.current >= 0:
                journal("partial", {"transfer_id": ts.transfer_id, "idx": ts.current, "path": None})
        fh, hasher, tmp_path = None, None, None

    def begin(idx: int, offset: int = 0):
        nonlocal fh, hasher, tmp_path
        if idx < 0 or idx >= len(files):
            raise p.ProtocolError(f"peer sent unknown file index {idx}")
        if fh:
            close_current(delete=False)
        keep = partials.get(idx)
        if offset and keep and os.path.exists(keep):
            tmp_path = Path(keep)
            name = tmp_path.name[:-len(".alpart")] if tmp_path.name.endswith(".alpart") else tmp_path.name
            final = tmp_path.with_name(name)
            hasher, got = _hash_prefix(str(tmp_path), offset, busy=link.busy)
            link.busy()
            if got != offset:
                raise p.ProtocolError("kept piece is shorter than expected")
            fh = open(tmp_path, "r+b")
            fh.truncate(offset)
            fh.seek(offset)
        else:
            offset = 0
            final = target_for(idx)
            tmp_path = final.with_suffix(final.suffix + ".alpart")
            fh = open(tmp_path, "wb")
            hasher = hashlib.blake2b(digest_size=32)
        partials.pop(idx, None)          # a second attempt always starts fresh
        final_by_idx[idx] = final
        ts.current = idx
        files[idx]["status"], files[idx]["done"] = "pass", offset
        if idx in ts.order:
            ts.order.remove(idx)
        if journal:
            journal("partial", {"transfer_id": ts.transfer_id, "idx": idx, "path": str(tmp_path)})

    def request(action: str, **kw):
        link.send_control(dict(kw, op="request", action=action, transfer_id=ts.transfer_id))

    def file_failed(idx: int, why: str):
        """This copy is bad: drop it and tell the sender, who sends it once more
        (or turns it back). Older senders can't resend, so it's turned back."""
        close_current(delete=True)
        ts.current = -1
        f = files[idx]
        f["note"] = why
        if acks:
            f["status"], f["done"] = "wait", 0
            if idx in ts.order:
                ts.order.remove(idx)
            ts.order.insert(0, idx)
            link.send_control({"op": "file_failed", "idx": idx, "reason": why,
                               "transfer_id": ts.transfer_id})
        else:
            f["status"] = "turned"
            if idx in ts.order:
                ts.order.remove(idx)

    try:
        while True:
            for c in controls.drain():
                a = c.get("action")
                if a in ("pause", "resume", "cancel"):
                    request(a)
                elif a == "skip":
                    request("skip", idx=c.get("idx"))
                elif a == "order":
                    request("order", order=c.get("order"))
            link.tick()
            if not _readable(sock, POLL):
                continue
            ftype, body = p.recv_frame(sock, session)
            link.heard()
            if ftype in (p.T_DATA, p.T_DATA_WIDE):
                idx, chunk = p.parse_data(body, wide=ftype == p.T_DATA_WIDE)
                if idx != ts.current or fh is None:
                    begin(idx)          # older senders never announce file_start
                if files[idx]["done"] + len(chunk) > files[idx]["size"]:
                    raise p.ProtocolError(f"the sender sent more of {files[idx]['name']} than it announced")
                fh.write(chunk)
                hasher.update(chunk)
                files[idx]["done"] += len(chunk)
                rate.account(len(chunk))
                ts.speed = rate.speed
                now = time.time()
                if now - last_emit > 0.1:
                    last_emit = now
                    _emit(ts, progress)
            elif ftype in (p.T_FILE_DONE, p.T_FILE_DONE_WIDE):
                idx, digest = p.parse_file_done(body, wide=ftype == p.T_FILE_DONE_WIDE)
                if idx != ts.current or fh is None:
                    begin(idx)          # zero-byte file: create it now
                fh.flush()
                os.fsync(fh.fileno())   # on disk before it's called delivered
                fh.close()
                fh = None
                if files[idx]["done"] != files[idx]["size"]:
                    file_failed(idx, "arrived at the wrong size")
                elif verify and hasher.digest() != digest:
                    file_failed(idx, "failed its integrity check")
                else:
                    if tmp_path and tmp_path.exists():
                        os.replace(tmp_path, final_by_idx[idx])
                    files[idx]["status"] = "done"
                    files[idx]["done"] = files[idx]["size"]
                    files[idx].pop("note", None)
                    if journal:
                        journal("partial", {"transfer_id": ts.transfer_id, "idx": idx, "path": None})
                    tmp_path, hasher, ts.current = None, None, -1
                    if acks:
                        link.send_control({"op": "file_ok", "idx": idx, "transfer_id": ts.transfer_id})
                _emit(ts, progress, force=True)
            elif ftype == p.T_CONTROL:
                msg = _control(body)
                op = msg.get("op")
                if op == "complete":
                    break
                if op == "file_start":
                    begin(int(msg.get("idx", -1)), max(0, int(msg.get("offset", 0) or 0)))
                elif op == "paused":
                    ts.status = "paused" if msg.get("value") else "active"
                    if ts.status == "paused":
                        rate.idle()
                        ts.speed = 0
                elif op == "order":
                    new = [int(i) for i in (msg.get("order") or []) if str(i).isdigit()]
                    if sorted(new) == sorted(ts.order):
                        ts.order = new
                elif op == "skipped":
                    idx = int(msg.get("idx", -1))
                    if 0 <= idx < len(files):
                        if idx == ts.current:
                            close_current(delete=True)
                            ts.current = -1
                        files[idx]["status"] = "turned"
                        if idx in ts.order:
                            ts.order.remove(idx)
                elif op == "add_files":
                    for f in msg.get("files") or []:
                        if isinstance(f, dict):
                            i = len(files)
                            files.append(entry(i, f))
                            if i not in delivered:
                                ts.order.append(i)
                elif op == "cancelled":
                    close_current(delete=True)
                    for f in files:
                        if f["status"] in ("wait", "pass"):
                            f["status"] = "turned"
                    ts.order, ts.current = [], -1
                    ts.status = "cancelled"
                    _emit(ts, progress, force=True)
                    if journal:
                        journal("end", {"transfer_id": ts.transfer_id})
                    return ts
                _emit(ts, progress, force=True)
    finally:
        if fh:
            fh.close()

    ts.status = "complete"
    _emit(ts, progress, force=True)
    if journal:
        journal("end", {"transfer_id": ts.transfer_id})
    return ts


# --------------------------------------------------------------------------- #
def snapshot(ts: TransferState) -> dict:
    live = [f for f in ts.files if f["status"] != "turned"]
    total = sum(f["size"] for f in live)
    moved = sum(f["done"] for f in live)
    ts.total_bytes, ts.moved_bytes = total, moved
    speed = ts.speed
    eta = (total - moved) / speed if speed > 0 else 0
    pct = (moved / total * 100) if total else 100.0
    return {
        "transfer_id": ts.transfer_id, "direction": ts.direction,
        "status": ts.status, "files": [dict(f) for f in ts.files],
        "order": list(ts.order), "current": ts.current,
        "total_bytes": total, "moved_bytes": moved, "percent": round(pct, 1),
        "speed_bps": speed, "eta_seconds": round(eta, 1),
        "peer": ts.peer, "error": ts.error, "save_dir": ts.save_dir, "resumed": ts.resumed,
    }


def _emit(ts: TransferState, progress: Optional[ProgressCb], force: bool = False):
    if progress:
        progress(snapshot(ts))


_snap = snapshot  # backwards-compatible name
