"""Builds a ready-to-send Acheron Transfer sharing package (zip).

There is one app. To bring someone else online you send them the same program
you are running: a zip containing AcheronTransfer.exe plus a short README. When
the app runs as a frozen exe the zip simply contains a copy of that exe; when
running from source it falls back to bundling the source form (core package,
UI, launcher, offline wheels).

Path resolution is deliberately defensive: nothing here depends on where the
project folder used to live, and the frozen exe is located via
``sys.executable``, never ``__file__``.
"""

from __future__ import annotations

import json
import os
import sys
import time
import zipfile
from pathlib import Path
from typing import Optional

_EXE_NAMES = ("AcheronTransfer.exe", "AetherLink.exe", "AetherLink-Station.exe")


def _source_root() -> Path:
    """Project root when running from source (the folder holding ``acheron/``)."""
    return Path(__file__).resolve().parent.parent.parent


def find_app_exe() -> Optional[Path]:
    """Locate the built AcheronTransfer exe for both frozen and source runs."""
    candidates = []
    if getattr(sys, "frozen", False):
        # The running program IS the app - share exactly this.
        candidates.append(Path(sys.executable).resolve())
    root = _source_root()
    for name in _EXE_NAMES:
        candidates.append(root / "dist" / name)
    for cand in candidates:
        try:
            if cand.is_file():
                return cand
        except OSError:
            continue
    return None


def _resolve_out_dir(config, out_dir: Optional[str]) -> Path:
    """Pick a real, existing place to write the zip (guards against a stale
    download_dir persisted before the project or profile moved)."""
    for cand in (out_dir, config["download_dir"],
                 str(Path.home() / "Downloads"), str(Path.home())):
        if not cand:
            continue
        p = Path(cand)
        if p.is_dir():
            return p
    return Path.home()


def make_share_zip(exe_path: Path, zip_path: Path) -> None:
    """Zip a built exe + README into a sendable package."""
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.write(exe_path, "AcheronTransfer.exe")
        z.writestr("README.txt", _READ_ME)


def build_share_package(config, identity=None, out_dir: str | None = None) -> str:
    """Create the sharing zip. Prefers the built exe; falls back to source."""
    directory = _resolve_out_dir(config, out_dir)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    zip_path = directory / f"AcheronTransfer-{stamp}.zip"

    exe = find_app_exe()
    root = _source_root()
    if exe is not None:
        make_share_zip(exe, zip_path)
        return str(zip_path)

    # Source fallback: bundle the runnable source form of the same app.
    pkg = root / "acheron"
    if not (pkg / "__main__.py").is_file():
        raise FileNotFoundError(
            "No built AcheronTransfer.exe was found and the source files are not "
            "available from this install. Build the exe (scripts/build.ps1), "
            "then export again.")
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("README.txt", _READ_ME_SOURCE)
        z.writestr("Run Acheron Transfer.bat", _RUN_BAT.replace("\n", "\r\n"))
        for p in sorted(pkg.rglob("*")):
            if p.is_file() and "__pycache__" not in p.parts and p.suffix != ".pyc":
                z.write(p, p.relative_to(root).as_posix())
        offdir = root / "offline_deps"
        if offdir.is_dir():
            for w in offdir.glob("*.whl"):
                # cryptography + cffi wheels only (keep the package small)
                if w.name.startswith(("cryptography", "cffi", "pycparser")):
                    z.write(w, f"offline_deps/{w.name}")
    return str(zip_path)


# Backwards-compatible alias (older UI builds call export_node -> this).
build_node_package = build_share_package
find_node_exe = find_app_exe


_READ_ME = """Acheron Transfer
================
Secure, direct, end-to-end encrypted file transfer between two computers.
No accounts, no servers - files go straight from one PC to the other.

GETTING CONNECTED (2 minutes)
1. Unzip this anywhere and double-click AcheronTransfer.exe.
   (Windows may warn about an unrecognized app: click "More info", then
   "Run anyway". If the firewall asks, click "Allow".)
2. Your browser opens the Acheron Transfer window.
3. One of you hosts, the other joins - it does not matter who:
     - The person whose screen says "Port opened automatically" after
       clicking Connect -> Host -> Start Hosting should be the host.
     - They copy their connection code and send it to the other person.
     - The other person clicks Connect -> Join, pastes the code, done.
4. Once the tunnel is up, EITHER of you can send files from the Send tab,
   and incoming files show up under Receive.

IF THE CONNECTION WON'T GO THROUGH
Only the HOST needs to be reachable. The app tells you on screen whether
your port could be opened automatically. If it says it couldn't:
  - Easiest fix: swap roles. Have the other person host and paste THEIR
    code instead. Whoever's app shows the green "port open" message hosts.
  - Or forward a port: the app shows step-by-step router instructions
    right under the connection code when this is needed.

Everything is encrypted end-to-end; the connection code is the only secret.
Send it over a channel you trust, and it stops working when the host stops
hosting.
"""

_READ_ME_SOURCE = _READ_ME + """
NOTE - source version
This zip contains the Python source form (no .exe was available when it was
exported). You need Python 3.9+ installed: double-click
"Run Acheron Transfer.bat" and it sets itself up.
"""

_RUN_BAT = """@echo off
cd /d "%~dp0"
python -c "import cryptography" 2>nul || python -m pip install --quiet --find-links offline_deps cryptography
python -m acheron
"""
