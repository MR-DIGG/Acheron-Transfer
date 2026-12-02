"""Remembers unfinished crossings on disk so they can be finished after the app
closes or the link drops.

Sender side: the file list and which files were already delivered.
Receiver side: where each half-received file (``.alpart``) is kept.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path


class Journal:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.Lock()
        self.data = {"send": {}, "recv": {}}
        try:
            stored = json.loads(self.path.read_text("utf-8"))
            if isinstance(stored, dict):
                for k in ("send", "recv"):
                    if isinstance(stored.get(k), dict):
                        self.data[k] = stored[k]
        except (OSError, ValueError):
            pass

    def _save(self):
        try:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data, indent=1), "utf-8")
            os.replace(tmp, self.path)
        except OSError:
            pass

    # -- sender ---------------------------------------------------------------
    def send_event(self, peer: str, kind: str, d: dict):
        tid = d.get("transfer_id")
        with self.lock:
            book = self.data["send"]
            if kind == "start":
                book[tid] = {"peer": peer, "time": time.time(), "files": d["files"], "done": d.get("done", [])}
            elif tid in book and kind == "add":
                book[tid]["files"].extend(d["files"])
            elif tid in book and kind == "done":
                if d["idx"] not in book[tid]["done"]:
                    book[tid]["done"].append(d["idx"])
            elif kind == "end":
                book.pop(tid, None)
            else:
                return
            self._save()

    def unfinished_send(self, peer: str = ""):
        """Newest unfinished outgoing crossing (to this peer if given)."""
        with self.lock:
            items = [(tid, c) for tid, c in self.data["send"].items() if not peer or c.get("peer") == peer]
        if not items:
            return None
        tid, c = max(items, key=lambda x: x[1].get("time", 0))
        return dict(c, transfer_id=tid)

    def forget_send(self, tid: str):
        with self.lock:
            if self.data["send"].pop(tid, None) is not None:
                self._save()

    # -- receiver -------------------------------------------------------------
    def recv_event(self, peer: str, kind: str, d: dict):
        tid = d.get("transfer_id")
        with self.lock:
            book = self.data["recv"]
            if kind == "start":
                entry = book.setdefault(tid, {"peer": peer, "partials": {}})
                entry["time"] = time.time()
                entry["save_dir"] = d.get("save_dir", "")
            elif kind == "partial" and tid in book:
                key = str(d["idx"])
                if d.get("path"):
                    book[tid]["partials"][key] = d["path"]
                else:
                    book[tid]["partials"].pop(key, None)
            elif kind == "end":
                entry = book.pop(tid, None)
                for pth in (entry or {}).get("partials", {}).values():
                    _remove(pth)
            else:
                return
            self._save()

    def partials(self, tid: str) -> dict:
        with self.lock:
            entry = self.data["recv"].get(tid) or {}
            return {int(k): v for k, v in entry.get("partials", {}).items() if os.path.exists(v)}

    def forget_recv(self, tid: str):
        with self.lock:
            entry = self.data["recv"].pop(tid, None)
            if entry is None:
                return
            for pth in entry.get("partials", {}).values():
                _remove(pth)
            self._save()


def _remove(pth):
    try:
        if pth and str(pth).endswith(".alpart"):
            os.remove(pth)
    except OSError:
        pass
