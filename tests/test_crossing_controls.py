"""Pause, turn back, reorder, add files mid-crossing, cancel, folders, and finishing
an interrupted crossing, between two real engines over localhost."""

import os
import time

import pytest

from acheron.core.transfer import specs_from_folder
from test_transfer import make_engine, wait_for


@pytest.fixture
def pair(tmp_path):
    host, guest = make_engine(tmp_path, "host"), make_engine(tmp_path, "guest")
    host.config.update({"bandwidth_limit_mbps": 40})     # ~5 MB/s so there is time to act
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


def snap(engine, direction):
    return engine.transfer.get(direction) or {}


def test_pause_skip_order_add(tmp_path, pair):
    host, guest = pair
    paths = make_files(tmp_path / "out", {"a.bin": 3_000_000, "b.bin": 200_000, "c.bin": 300_000, "d.bin": 100_000})
    assert host.send_files(paths)["ok"]
    assert wait_for(lambda: snap(host, "send").get("status") == "active" and snap(host, "send").get("current") == 0)

    assert host.control("pause")["ok"]
    assert wait_for(lambda: snap(guest, "recv").get("status") == "paused")
    moved = snap(host, "send")["moved_bytes"]
    time.sleep(0.6)
    assert snap(host, "send")["moved_bytes"] == moved          # nothing moves while paused

    # the receiver turns back c.bin and reorders: d before b
    assert guest.control("skip", idx=2)["ok"]
    assert guest.control("order", order=[3, 1])["ok"]
    extra = make_files(tmp_path / "more", {"e.bin": 50_000})
    assert host.send_files(extra)["ok"]                          # joins the back of the line
    ok = wait_for(lambda: snap(host, "send").get("order") == [3, 1, 4], 5)
    assert ok, (snap(host, "send").get("order"), snap(host, "send").get("status"), [f["status"] for f in snap(host, "send")["files"]])
    assert snap(guest, "recv")["files"][2]["status"] == "turned"

    assert guest.control("resume")["ok"]
    assert wait_for(lambda: len(guest.history) == 1 and guest.status == "connected")
    inbox = tmp_path / "guest" / "downloads"
    for n in ("a.bin", "b.bin", "d.bin", "e.bin"):
        assert (inbox / n).read_bytes() == (tmp_path / ("more" if n == "e.bin" else "out") / n).read_bytes()
    assert not (inbox / "c.bin").exists()
    assert not list(inbox.glob("*.alpart"))
    assert guest.history[0]["status"] == "partial" and guest.history[0]["delivered"] == 4


def test_cancel_keeps_delivered(tmp_path, pair):
    host, guest = pair
    paths = make_files(tmp_path / "out", {"a.bin": 10_000, "b.bin": 3_000_000, "c.bin": 10_000})
    assert host.send_files(paths)["ok"]
    assert wait_for(lambda: snap(host, "send").get("current") == 1)
    assert guest.control("cancel")["ok"]
    assert wait_for(lambda: len(host.history) == 1 and len(guest.history) == 1)
    inbox = tmp_path / "guest" / "downloads"
    assert (inbox / "a.bin").exists() and not (inbox / "b.bin").exists()
    assert not list(inbox.glob("*.alpart"))
    assert host.history[0]["status"] == "cancelled"


def test_folder_keeps_its_layout(tmp_path, pair):
    host, guest = pair
    src = tmp_path / "Holiday"
    make_files(src, {"one.jpg": 1000})
    make_files(src / "day 2", {"two.jpg": 2000})
    specs = specs_from_folder(str(src))
    assert [s.rel for s in specs] == ["Holiday/one.jpg", "Holiday/day 2/two.jpg"]
    assert host.send_files(specs)["ok"]
    assert wait_for(lambda: len(guest.history) == 1)
    inbox = tmp_path / "guest" / "downloads"
    assert (inbox / "Holiday" / "one.jpg").read_bytes() == (src / "one.jpg").read_bytes()
    assert (inbox / "Holiday" / "day 2" / "two.jpg").read_bytes() == (src / "day 2" / "two.jpg").read_bytes()


def test_finish_after_link_drops(tmp_path):
    host, guest = make_engine(tmp_path, "host"), make_engine(tmp_path, "guest")
    host.config.update({"bandwidth_limit_mbps": 40})
    ready = host.start_hosting()
    assert guest.join(ready["connection_code"])["ok"]
    assert wait_for(lambda: host.status == "connected" and guest.status == "connected")
    paths = make_files(tmp_path / "out", {"a.bin": 20_000, "b.bin": 4_000_000, "c.bin": 30_000})
    assert host.send_files(paths)["ok"]
    assert wait_for(lambda: snap(host, "send").get("current") == 1 and snap(host, "send")["files"][1]["done"] > 500_000)
    guest.disconnect()                                           # the link drops mid-file
    assert wait_for(lambda: host.status == "hosting")
    inbox = tmp_path / "guest" / "downloads"
    assert list(inbox.glob("b.bin.alpart"))                      # half-received piece is kept
    uf = host.unfinished()
    assert uf and [f["delivered"] for f in uf["files"]] == [True, False, False]

    host.config.update({"bandwidth_limit_mbps": 0})
    assert guest.join(ready["connection_code"])["ok"]
    assert wait_for(lambda: host.status == "connected" and guest.status == "connected")
    assert host.finish_unfinished()["ok"]
    assert wait_for(lambda: any(h["status"] == "complete" for h in guest.history))
    for n in ("a.bin", "b.bin", "c.bin"):
        assert (inbox / n).read_bytes() == (tmp_path / "out" / n).read_bytes()
    assert not (inbox / "a (1).bin").exists()                    # not sent twice
    assert not list(inbox.glob("*.alpart"))
    assert host.unfinished() is None
    guest.disconnect()
    host.disconnect()
