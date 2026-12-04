"""Failure paths: bad callers, failed checks, both sides sending, dead links,
hostile sizes, a full disk, huge file lists, and the local UI server."""

import os
import socket
import threading
import time

import pytest

from acheron.core import engine as E
from acheron.core import protocol as p
from acheron.core import transfer as T
from acheron.core.crypto import HandshakeState, generate_pairing_secret
from test_transfer import make_engine, wait_for


@pytest.fixture
def pair(tmp_path):
    host, guest = make_engine(tmp_path, "host"), make_engine(tmp_path, "guest")
    ready = host.start_hosting()
    assert ready["ok"], ready
    assert guest.join(ready["connection_code"])["ok"]
    assert wait_for(lambda: host.status == "connected" and guest.status == "connected")
    yield host, guest
    guest.disconnect()
    host.disconnect()


def make_files(folder, sizes):
    folder.mkdir(parents=True, exist_ok=True)
    out = []
    for name, size in sizes.items():
        pth = folder / name
        pth.write_bytes(os.urandom(size))
        out.append(str(pth))
    return out


def downloads(engine):
    return sorted(os.listdir(engine.config["download_dir"]))


def session_pair():
    """Two ends of a socket with a finished handshake, for driving one side by hand."""
    a, b = socket.socketpair()
    secret = generate_pairing_secret()
    i = HandshakeState(True, secret)
    r = HandshakeState(False, secret)
    msg2 = r.read(i.start())
    r.read(i.read(msg2))
    return a, i.session(), b, r.session()


# -- hosting survives bad callers ---------------------------------------------
def test_host_keeps_accepting_after_a_junk_connection(tmp_path):
    host, guest = make_engine(tmp_path, "host"), make_engine(tmp_path, "guest")
    ready = host.start_hosting()
    junk = socket.create_connection(("127.0.0.1", ready["port"]))
    junk.sendall(b"x" * 48)
    junk.close()
    time.sleep(0.3)
    assert host.status == "hosting"
    assert guest.join(ready["connection_code"])["ok"]
    assert wait_for(lambda: host.status == "connected" and guest.status == "connected", 10)
    guest.disconnect()
    host.disconnect()


# -- a file that fails its check is sent again, and the sender is told -------
def corrupt_digest(monkeypatch, times):
    real = p.send_file_done
    left = {"n": times}

    def fake(sock, session, idx, digest):
        if idx == 0 and left["n"] > 0:
            left["n"] -= 1
            digest = bytes(32)
        real(sock, session, idx, digest)
    monkeypatch.setattr(p, "send_file_done", fake)


def test_failed_file_is_sent_again_and_arrives(tmp_path, pair, monkeypatch):
    host, guest = pair
    corrupt_digest(monkeypatch, times=1)
    paths = make_files(tmp_path / "out", {"a.bin": 300_000, "b.bin": 1000})
    assert guest.send_files(paths)["ok"]
    assert wait_for(lambda: guest.history and host.history)
    assert guest.history[-1]["status"] == "complete"
    assert host.history[-1]["status"] == "complete"
    assert downloads(host) == ["a.bin", "b.bin"]
    with open(paths[0], "rb") as a, open(os.path.join(host.config["download_dir"], "a.bin"), "rb") as b:
        assert a.read() == b.read()


def test_file_that_keeps_failing_is_turned_back_and_the_rest_arrives(tmp_path, pair, monkeypatch):
    host, guest = pair
    corrupt_digest(monkeypatch, times=5)
    paths = make_files(tmp_path / "out", {"a.bin": 50_000, "b.bin": 1000})
    assert guest.send_files(paths)["ok"]
    assert wait_for(lambda: guest.history and host.history)
    # the sender no longer claims the crossing went fine
    assert guest.history[-1]["status"] == "partial"
    assert guest.history[-1]["delivered"] == 1
    assert host.history[-1]["status"] == "partial"
    assert downloads(host) == ["b.bin"]
    assert guest.journal.unfinished_send() is None


# -- both press Send at once ---------------------------------------------------
def test_both_sides_sending_at_once_both_arrive(tmp_path, pair):
    host, guest = pair
    a = make_files(tmp_path / "h", {"from-host.bin": 200_000})
    b = make_files(tmp_path / "g", {"from-guest.bin": 200_000})
    assert host.send_files(a)["ok"] and guest.send_files(b)["ok"]
    assert wait_for(lambda: len(host.history) == 2 and len(guest.history) == 2, 20)
    assert all(h["status"] == "complete" for h in host.history + guest.history)
    assert downloads(host) == ["from-guest.bin"]
    assert downloads(guest) == ["from-host.bin"]


# -- very long file lists ------------------------------------------------------
def test_long_lists_page_and_wide_indexes_work(tmp_path, pair, monkeypatch):
    host, guest = pair
    monkeypatch.setattr(T, "MANIFEST_PAGE", 3)        # list goes out in pages of 3
    monkeypatch.setattr(p, "SHORT_INDEX_MAX", 2)      # files past #2 use 4-byte indexes
    paths = make_files(tmp_path / "out", {f"f{i}.bin": 100 + i for i in range(8)})
    assert guest.send_files(paths)["ok"]
    assert wait_for(lambda: guest.history and host.history)
    assert host.history[-1]["status"] == "complete"
    assert host.history[-1]["file_count"] == 8
    assert downloads(host) == sorted(f"f{i}.bin" for i in range(8))


def test_wide_index_frames_round_trip():
    a, sa, b, sb = session_pair()
    p.send_data(a, sa, 70_000, b"hello")
    p.send_file_done(a, sa, 70_000, bytes(range(32)))
    ftype, body = p.recv_frame(b, sb)
    assert ftype == p.T_DATA_WIDE and p.parse_data(body, wide=True) == (70_000, b"hello")
    ftype, body = p.recv_frame(b, sb)
    assert ftype == p.T_FILE_DONE_WIDE and p.parse_file_done(body, wide=True) == (70_000, bytes(range(32)))


# -- dead links ----------------------------------------------------------------
def test_receiver_notices_a_silent_sender(tmp_path, monkeypatch):
    monkeypatch.setattr(T, "DEAD_AFTER", 1.0)
    a, sa, b, sb = session_pair()
    manifest = {"op": "manifest", "transfer_id": "t1", "caps": T.CAPS,
                "files": [{"name": "x.bin", "size": 10}], "total": 10}
    started = time.time()
    with pytest.raises(ConnectionError):
        # the "sender" end (a) never says anything after the manifest
        T.recv_files(b, sb, manifest, save_dir=str(tmp_path))
    assert time.time() - started < 5
    a.close()


def test_a_long_pause_does_not_drop_the_link(tmp_path, pair, monkeypatch):
    host, guest = pair
    monkeypatch.setattr(T, "DEAD_AFTER", 1.5)
    monkeypatch.setattr(T, "KEEPALIVE_EVERY", 0.3)
    host.config.update({"bandwidth_limit_mbps": 8})
    paths = make_files(tmp_path / "out", {"a.bin": 600_000})
    assert host.send_files(paths)["ok"]
    assert wait_for(lambda: (host.transfer.get("send") or {}).get("status") == "active")
    host.control("pause")
    time.sleep(3.5)                                   # well past DEAD_AFTER
    assert guest.status == "transferring"
    host.control("resume")
    assert wait_for(lambda: host.history and guest.history, 20)
    assert guest.history[-1]["status"] == "complete"


# -- sizes and space -----------------------------------------------------------
def test_receiver_refuses_more_bytes_than_announced(tmp_path):
    a, sa, b, sb = session_pair()
    manifest = {"op": "manifest", "transfer_id": "t2", "files": [{"name": "x.bin", "size": 10}], "total": 10}

    def sender():
        p.recv_frame(a, sa)                           # accept
        p.send_control(a, sa, {"op": "file_start", "idx": 0, "offset": 0, "transfer_id": "t2"})
        p.send_data(a, sa, 0, b"y" * 20)
    threading.Thread(target=sender, daemon=True).start()
    with pytest.raises(p.ProtocolError):
        T.recv_files(b, sb, manifest, save_dir=str(tmp_path))
    assert not (tmp_path / "x.bin").exists()


def test_crossing_too_big_for_the_disk_is_declined(tmp_path, pair, monkeypatch):
    host, guest = pair

    class Usage:
        free = 1000
    monkeypatch.setattr(E.shutil, "disk_usage", lambda _: Usage())
    paths = make_files(tmp_path / "out", {"a.bin": 5000})
    assert guest.send_files(paths)["ok"]
    assert wait_for(lambda: (guest.transfer.get("send") or {}).get("status") == "declined")
    evs = [e for e in host.get_events(0)["events"] if e["type"] == "incoming_refused"]
    assert evs and "Not enough space" in evs[0]["data"]["error"]
    assert downloads(host) == []


# -- the app never freezes in "transferring" -----------------------------------
def test_unexpected_error_returns_the_app_to_a_usable_state(tmp_path, pair, monkeypatch):
    host, guest = pair

    def boom(*a, **k):
        raise ValueError("something unexpected")
    monkeypatch.setattr(T, "send_files", boom)
    paths = make_files(tmp_path / "out", {"a.bin": 10})
    assert guest.send_files(paths)["ok"]
    assert wait_for(lambda: guest.status == "idle", 10)
    assert (guest.transfer.get("send") or {}).get("error") == "something unexpected"
