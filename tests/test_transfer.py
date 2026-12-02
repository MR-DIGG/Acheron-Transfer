"""Two copies of the engine connect over localhost and move real files."""

import hashlib
import os
import time

import pytest

from acheron.core.config import Config
from acheron.core.engine import LinkEngine


def make_engine(tmp_path, name):
    folder = tmp_path / name
    (folder / "downloads").mkdir(parents=True)
    cfg = Config(path=folder / "settings.json")
    cfg.update({"download_dir": str(folder / "downloads"), "upnp_enabled": False,
                "advertise_ip": "127.0.0.1", "manual_port": 0,
                "require_confirmation": False})
    return LinkEngine(cfg, device_name=name)


def wait_for(check, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        if check():
            return True
        time.sleep(0.05)
    return False


@pytest.fixture
def pair(tmp_path):
    host, guest = make_engine(tmp_path, "host"), make_engine(tmp_path, "guest")
    ready = host.start_hosting()
    assert ready["ok"], ready
    assert guest.join(ready["connection_code"])["ok"]
    assert wait_for(lambda: host.status == "connected" and guest.status == "connected")
    assert host.peer["fingerprint"] and guest.peer["fingerprint"]
    yield host, guest
    guest.disconnect()
    host.disconnect()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize("direction", ["host_to_guest", "guest_to_host"])
def test_files_arrive_intact(tmp_path, pair, direction):
    sender, receiver = pair if direction == "host_to_guest" else pair[::-1]
    src = tmp_path / "outbox"
    src.mkdir()
    files = {"small.txt": b"obol for the ferryman\n",
             "big.bin": os.urandom(3 * 1024 * 1024 + 17)}
    for name, data in files.items():
        (src / name).write_bytes(data)

    res = sender.send_files([str(src / n) for n in files])
    assert res["ok"], res
    inbox = receiver.config["download_dir"]
    assert wait_for(lambda: len(receiver.history) == 1 and receiver.status == "connected")
    for name in files:
        assert digest(src / name) == digest(tmp_path / inbox / name)
