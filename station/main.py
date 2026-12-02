"""AetherLink Station - user-facing app (browser edition, zero heavy deps).

Runs a tiny local-only HTTP server that serves the UI and bridges its
JavaScript API to the shared LinkEngine, then opens your default browser. The
only third-party dependency is `cryptography`; the GUI, HTTP bridge and native
file pickers all use the Python standard library (http.server + tkinter).

Run:  python station/main.py     (or use run_station.bat / the built .exe)
"""

from __future__ import annotations

import json
import os
import queue
import secrets
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)
for pth in (ROOT, getattr(sys, "_MEIPASS", "")):
    if pth and pth not in sys.path:
        sys.path.insert(0, pth)

from aetherlink import __version__
from aetherlink.config import Config
from aetherlink.engine import LinkEngine
from aetherlink.identity import Identity

HOST = "127.0.0.1"
DEFAULT_PORT = 8760
SESSION_TOKEN = secrets.token_urlsafe(24)


def resource_dir() -> str:
    base = getattr(sys, "_MEIPASS", ROOT)
    for cand in (os.path.join(base, "ui"),
                 os.path.join(base, "station", "ui"),
                 os.path.join(BASE, "ui")):
        if os.path.isdir(cand):
            return cand
    return os.path.join(BASE, "ui")


# --------------------------------------------------------------------------- #
# Native file dialogs are marshalled to the main thread (tkinter is not
# thread-safe). HTTP worker threads enqueue a request and block for the result.
# --------------------------------------------------------------------------- #
class DialogBroker:
    def __init__(self):
        self.q: "queue.Queue" = queue.Queue()

    def request(self, kind: str):
        done = threading.Event()
        box = {}
        self.q.put((kind, box, done))
        done.wait(timeout=300)
        return box.get("result")

    def pump_once(self):
        try:
            kind, box, done = self.q.get(timeout=0.2)
        except queue.Empty:
            return
        try:
            box["result"] = self._run_dialog(kind)
        except Exception:
            box["result"] = None
        finally:
            done.set()

    def _run_dialog(self, kind: str):
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        try:
            if kind == "files":
                return list(filedialog.askopenfilenames(title="Select files to send"))
            if kind == "folder":
                return filedialog.askdirectory(title="Choose download folder") or ""
        finally:
            root.destroy()
        return None


class Api:
    """Method names mirror window.pywebview.api exactly (UI is unchanged)."""

    def __init__(self, broker: DialogBroker):
        self.broker = broker
        self.config = Config()
        self.identity = Identity()
        self.engine = LinkEngine(self.config, device_name="AetherLink Station",
                                 local_fingerprint=self.identity.fingerprint)

    def get_state(self, *_):
        st = self.engine.state()
        st["version"] = __version__
        try:
            from station.packager import find_app_exe
        except ImportError:
            from packager import find_app_exe
        st["node_built"] = find_app_exe() is not None
        return st

    def get_settings(self, *_):
        return self.config.values

    def save_settings(self, patch=None):
        patch = patch or {}
        self.config.update(patch)
        if "start_on_boot" in patch:
            _apply_start_on_boot(bool(patch["start_on_boot"]))
        return {"ok": True}

    def start_hosting(self, *_):
        return self.engine.start_hosting()

    def stop_hosting(self, *_):
        return self.engine.disconnect()

    def join(self, code=""):
        return self.engine.join(code or "")

    def disconnect(self, *_):
        return self.engine.disconnect()

    def browse_files(self, *_):
        paths = self.broker.request("files") or []
        out = []
        for pth in paths:
            try:
                size = os.path.getsize(pth)
            except OSError:
                size = 0
            out.append({"path": pth, "name": os.path.basename(pth), "size": size})
        return {"paths": out}

    def send_files(self, paths=None):
        # Accept plain path strings or {path, name, size} objects from the UI.
        norm = []
        for pth in (paths or []):
            if isinstance(pth, dict):
                pth = pth.get("path", "")
            if pth:
                norm.append(str(pth))
        return self.engine.send_files(norm)

    def respond_incoming(self, transfer_id=None, accept=False):
        return self.engine.respond_incoming(bool(accept))

    def browse_download_dir(self, *_):
        path = self.broker.request("folder")
        if path:
            self.config.update({"download_dir": path})
            return {"path": path}
        return {"path": self.config["download_dir"]}

    def regenerate_identity(self, *_):
        fp = self.identity.regenerate()
        self.engine.local_fingerprint = fp
        return {"ok": True, "fingerprint": fp}

    def export_node(self, *_):
        """Builds the sharing zip (one app for everyone; name kept for UI compat)."""
        try:
            from station.packager import build_share_package
        except ImportError:
            from packager import build_share_package
        try:
            return {"ok": True, "path": build_share_package(self.config, self.identity)}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc)}

    export_share = export_node

    def poll_events(self, since=0):
        return self.engine.get_events(int(since or 0))


def _apply_start_on_boot(enable: bool) -> None:
    """Register/unregister Station in the current user's Windows Run key.
    Best-effort: silently no-ops on non-Windows or when running from source
    without a stable executable path."""
    try:
        import winreg
    except ImportError:
        return
    # Built exe: sys.executable IS the app. From source: launch via pythonw
    # with the script path so no console window appears at login.
    if getattr(sys, "frozen", False):
        cmd = f'"{sys.executable}"'
    else:
        script = os.path.abspath(__file__)
        pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        runner = pyw if os.path.isfile(pyw) else sys.executable
        cmd = f'"{runner}" "{script}"'
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                             r"Software\Microsoft\Windows\CurrentVersion\Run",
                             0, winreg.KEY_SET_VALUE)
        with key:
            if enable:
                winreg.SetValueEx(key, "AetherLink", 0, winreg.REG_SZ, cmd)
            else:
                try:
                    winreg.DeleteValue(key, "AetherLink")
                except FileNotFoundError:
                    pass
    except OSError:
        pass


def make_handler(api: Api, ui_dir: str):
    index_html = _prepare_index(ui_dir)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):  # silence console spam
            pass

        def _send(self, code, body: bytes, ctype: str):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path in ("/", "/index.html"):
                return self._send(200, index_html.encode("utf-8"), "text/html; charset=utf-8")
            safe = os.path.normpath(path.lstrip("/"))
            full = os.path.abspath(os.path.join(ui_dir, safe))
            # Containment check: resolved path must stay inside ui_dir. This
            # also rejects absolute/drive-letter paths ("/C:/...") that
            # os.path.join would otherwise let escape on Windows.
            try:
                inside = os.path.commonpath([full, os.path.abspath(ui_dir)]) == os.path.abspath(ui_dir)
            except ValueError:  # different drives on Windows
                inside = False
            if not inside:
                return self._send(403, b"forbidden", "text/plain")
            if os.path.isfile(full):
                ctype = _ctype(full)
                with open(full, "rb") as fh:
                    return self._send(200, fh.read(), ctype)
            return self._send(404, b"not found", "text/plain")

        def do_POST(self):
            if self.path.split("?", 1)[0] != "/api":
                return self._send(404, b"not found", "text/plain")
            if self.headers.get("X-AL-Token") != SESSION_TOKEN:
                return self._send(403, b"bad token", "text/plain")
            length = int(self.headers.get("Content-Length", 0))
            try:
                req = json.loads(self.rfile.read(length) or b"{}")
                method = req.get("method", "")
                args = req.get("args", [])
                fn = getattr(api, method, None)
                if not callable(fn) or method.startswith("_"):
                    raise ValueError(f"unknown method {method}")
                result = fn(*args) if isinstance(args, list) else fn(args)
                body = json.dumps({"ok": True, "result": result}).encode("utf-8")
                return self._send(200, body, "application/json")
            except Exception as exc:  # noqa: BLE001
                body = json.dumps({"ok": False, "error": str(exc)}).encode("utf-8")
                return self._send(200, body, "application/json")

    return Handler


def _ctype(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    return {".html": "text/html; charset=utf-8", ".css": "text/css",
            ".js": "text/javascript", ".svg": "image/svg+xml",
            ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2"}.get(ext, "application/octet-stream")


def _prepare_index(ui_dir: str) -> str:
    """Inject the fetch-based bridge so the unchanged app.js sees a live API."""
    with open(os.path.join(ui_dir, "index.html"), encoding="utf-8") as fh:
        html = fh.read()
    bridge = (
        "<script>\n"
        f'window.__AL_TOKEN__="{SESSION_TOKEN}";\n'
        "if(!(window.pywebview&&window.pywebview.api)){\n"
        "  const call=(method,args)=>fetch('/api',{method:'POST',"
        "headers:{'Content-Type':'application/json','X-AL-Token':window.__AL_TOKEN__},"
        "body:JSON.stringify({method,args})}).then(r=>r.json()).then(j=>{"
        "if(!j.ok)throw new Error(j.error||'api error');return j.result;});\n"
        "  window.pywebview={api:new Proxy({},{get:(_,m)=>(...a)=>call(m,a)})};\n"
        "}\n</script>\n"
    )
    if "<script src=\"app.js\"></script>" in html:
        html = html.replace("<script src=\"app.js\"></script>",
                            bridge + "<script src=\"app.js\"></script>")
    else:
        html = html.replace("</body>", bridge + "</body>")
    return html


def main():
    broker = DialogBroker()
    api = Api(broker)
    ui_dir = resource_dir()
    handler = make_handler(api, ui_dir)

    port = DEFAULT_PORT
    for candidate in range(DEFAULT_PORT, DEFAULT_PORT + 20):
        try:
            httpd = ThreadingHTTPServer((HOST, candidate), handler)
            port = candidate
            break
        except OSError:
            continue
    else:
        print("Could not bind a local port for the UI.")
        return

    url = f"http://{HOST}:{port}/?t={SESSION_TOKEN[:6]}"
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    print(f"Acheron Transfer v{__version__} running at {url}")
    print("Keep this window open. Close it to quit Acheron Transfer.")
    try:
        webbrowser.open(url)
    except Exception:
        print(f"Open your browser to: {url}")

    # Main thread services native file dialogs (tkinter must run here).
    try:
        while True:
            broker.pump_once()
    except KeyboardInterrupt:
        print("Shutting down.")
        httpd.shutdown()


if __name__ == "__main__":
    main()
