"""Persistent device identity (a stable fingerprint shown in the UI)."""

from __future__ import annotations

import os
from hashlib import sha256
from pathlib import Path

from .config import data_dir


def _fingerprint(seed: bytes) -> str:
    h = sha256(seed).hexdigest().upper()
    return "-".join(h[i:i + 4] for i in range(0, 16, 4))


class Identity:
    def __init__(self, path: Path | str | None = None):
        # Accept str paths too (the Node passes os.path.join(...) results).
        self.path = Path(path) if path else (data_dir() / "identity.key")
        if self.path.exists():
            self._seed = self.path.read_bytes()
        else:
            self._seed = os.urandom(32)
            self.path.write_bytes(self._seed)

    @property
    def fingerprint(self) -> str:
        return _fingerprint(self._seed)

    def regenerate(self) -> str:
        self._seed = os.urandom(32)
        self.path.write_bytes(self._seed)
        return self.fingerprint
