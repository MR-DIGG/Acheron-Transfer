"""The sharing zip people send to the other person."""

import zipfile
from pathlib import Path

from acheron.app import packager


def test_share_zip_contains_app_and_instructions(tmp_path):
    exe = tmp_path / "AcheronTransfer.exe"
    exe.write_bytes(b"MZ fake exe")
    out = tmp_path / "share.zip"
    packager.make_share_zip(exe, out)
    with zipfile.ZipFile(out) as z:
        assert sorted(z.namelist()) == ["AcheronTransfer.exe", "README.txt"]


def test_source_fallback_includes_whole_app(tmp_path, monkeypatch):
    monkeypatch.setattr(packager, "find_app_exe", lambda: None)
    path = packager.build_share_package({"download_dir": str(tmp_path)})
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())
    for needed in ("acheron/__main__.py", "acheron/app/server.py", "acheron/core/engine.py",
                   "acheron/app/ui/index.html", "acheron/app/ui/fonts/cinzel.woff2",
                   "Run Acheron Transfer.bat", "README.txt"):
        assert needed in names, needed
    assert not any("__pycache__" in n for n in names)
    assert Path(packager._source_root(), "acheron").is_dir()
