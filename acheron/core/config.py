"""User settings and app data directories (Windows-first, cross-platform safe)."""

from __future__ import annotations

import json
import os
from pathlib import Path

APP_NAME = "AetherLink"


def data_dir() -> Path:
    base = os.environ.get("APPDATA") or os.path.expanduser("~/.config")
    d = Path(base) / APP_NAME
    d.mkdir(parents=True, exist_ok=True)
    return d


def default_download_dir() -> str:
    return str(Path(os.path.expanduser("~")) / "Downloads")


DEFAULTS = {
    "download_dir": default_download_dir(),
    "start_on_boot": False,
    "notifications": True,
    "upnp_enabled": True,
    "manual_port": 47600,
    "advertise_ip": "",              # "" = auto-detect; set to a VPN IP (e.g. Tailscale 100.x) to host over a VPN
    "auto_accept_paired": False,
    "require_confirmation": True,
    "cipher": "chacha20-poly1305",
    "bandwidth_limit_mbps": 0,       # 0 = unlimited
    "verify_integrity": True,
    "chunk_size_kb": 256,
    "lan_visible": True,             # show this computer to others on the local network
}


class Config:
    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path else (data_dir() / "settings.json")
        self.values = dict(DEFAULTS)
        self.load()

    def load(self) -> None:
        if self.path.exists():
            try:
                stored = json.loads(self.path.read_text("utf-8"))
                for k, v in stored.items():
                    if k in DEFAULTS:
                        self.values[k] = v
            except (json.JSONDecodeError, OSError):
                pass
        self._validate_paths()

    def _validate_paths(self) -> None:
        """A moved project or renamed folder can leave a stale download_dir in
        settings.json. Fall back to the default rather than silently saving
        files (or exported Node packages) into a location that no longer
        exists."""
        d = self.values.get("download_dir") or ""
        try:
            valid = bool(d) and Path(d).is_dir()
        except OSError:
            valid = False
        if not valid:
            self.values["download_dir"] = DEFAULTS["download_dir"]

    def save(self) -> None:
        self.path.write_text(json.dumps(self.values, indent=2), "utf-8")

    def update(self, patch: dict) -> None:
        for k, v in patch.items():
            if k in DEFAULTS:
                self.values[k] = v
        self._validate_paths()
        self.save()

    def __getitem__(self, key):
        return self.values[key]
