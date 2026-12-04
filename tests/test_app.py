"""The local web server that shows the interface."""

import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("APPDATA", str(tmp_path))  # keep settings out of the real profile
    from acheron.app import server
    api = server.Api(server.DialogBroker())
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(api, server.resource_dir()))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield server, f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


def get(url):
    with urllib.request.urlopen(url, timeout=5) as r:
        return r.status, r.read()


def call(base, method, token):
    req = urllib.request.Request(base + "/api", method="POST",
                                 data=json.dumps({"method": method, "args": []}).encode(),
                                 headers={"X-AL-Token": token})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read())


def test_serves_interface_and_bundled_files(app):
    _, base = app
    status, body = get(base + "/")
    assert status == 200 and b"Acheron Transfer" in body
    for asset in ("app.js", "styles.css", "ferryman.js", "favicon.png",
                  "fonts/cinzel.woff2", "fonts/spectral-400.woff2", "fonts/courier-prime-400.woff2"):
        assert get(f"{base}/{asset}")[0] == 200, asset


def test_api_needs_the_session_token(app):
    server, base = app
    with pytest.raises(urllib.error.HTTPError) as err:
        call(base, "get_state", "wrong")
    assert err.value.code == 403
    state = call(base, "get_state", server.SESSION_TOKEN)
    assert state["ok"] and state["result"]["status"] == "idle"


def test_cannot_read_files_outside_the_interface(app):
    _, base = app
    with pytest.raises(urllib.error.HTTPError) as err:
        get(base + "/..%2f..%2fpyproject.toml")
    assert err.value.code in (403, 404)


def test_requests_for_another_host_name_are_refused(app):
    """DNS rebinding: a web page's own domain pointed at 127.0.0.1 is turned away."""
    server, base = app
    for path, method in (("/", "GET"), ("/api", "POST")):
        req = urllib.request.Request(base + path, method=method, headers={
            "Host": "evil.example:80", "X-AL-Token": server.SESSION_TOKEN},
            data=(b"{}" if method == "POST" else None))
        with pytest.raises(urllib.error.HTTPError) as err:
            urllib.request.urlopen(req, timeout=5)
        assert err.value.code == 403
