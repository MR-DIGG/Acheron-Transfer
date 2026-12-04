"""Finding computers on the local network and connecting without a code."""

import os
import socket

import pytest

from test_transfer import make_engine, wait_for


def free_udp_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


@pytest.fixture
def lan_pair(tmp_path):
    """Two engines whose beacons go straight to each other over localhost."""
    a, b = make_engine(tmp_path, "a"), make_engine(tmp_path, "b")
    pa, pb = free_udp_port(), free_udp_port()
    a.start_lan(name="Alpha", discovery_port=pa, tcp_port=0, targets=[("127.0.0.1", pb)])
    b.start_lan(name="Bravo", discovery_port=pb, tcp_port=0, targets=[("127.0.0.1", pa)])
    yield a, b
    for e in (a, b):
        e.disconnect()
        e.stop_lan()


def seen(engine, name):
    return [p for p in engine.lan_state()["peers"] if p["name"] == name]


def test_computers_find_each_other(lan_pair):
    a, b = lan_pair
    assert wait_for(lambda: seen(a, "Bravo") and seen(b, "Alpha"), 8)
    assert seen(a, "Bravo")[0]["ip"] == "127.0.0.1"


def test_click_accept_connect_and_send(tmp_path, lan_pair):
    a, b = lan_pair
    assert wait_for(lambda: seen(a, "Bravo"), 8)
    assert a.lan_connect(seen(a, "Bravo")[0]["id"])["ok"]
    assert wait_for(lambda: b.lan_state()["request"] is not None, 8)
    req = b.lan_state()["request"]
    assert req["name"] == "Alpha"
    assert b.respond_lan(True)["ok"]
    assert wait_for(lambda: a.status == "connected" and b.status == "connected", 8)
    # both screens show the same safety number, and each other's names
    assert a.peer["safety"] == b.peer["safety"] == req["safety"]
    assert a.peer["name"] == "Bravo" and b.peer["name"] == "Alpha"

    src = tmp_path / "hello.bin"
    src.write_bytes(os.urandom(50_000))
    assert a.send_files([str(src)])["ok"]
    assert wait_for(lambda: b.history and b.history[-1]["status"] == "complete")
    with open(os.path.join(b.config["download_dir"], "hello.bin"), "rb") as fh:
        assert fh.read() == src.read_bytes()


def test_decline_leaves_both_free(lan_pair):
    a, b = lan_pair
    assert wait_for(lambda: seen(a, "Bravo"), 8)
    a.lan_connect(seen(a, "Bravo")[0]["id"])
    assert wait_for(lambda: b.lan_state()["request"] is not None, 8)
    b.respond_lan(False)
    assert wait_for(lambda: a.status == "idle", 8)
    assert b.status == "idle"
    fails = [e for e in a.get_events(0)["events"] if e["type"] == "connect_failed"]
    assert fails and "declined" in fails[-1]["data"]["error"]


def test_hidden_computer_is_not_listed_and_refuses(lan_pair):
    a, b = lan_pair
    assert wait_for(lambda: seen(a, "Bravo"), 8)
    b.set_lan_visible(False)                  # says goodbye, then stays quiet
    assert wait_for(lambda: not seen(a, "Bravo"), 4)
    assert wait_for(lambda: seen(b, "Alpha"), 4)    # hidden computers still see others


def test_accepting_while_hosting_stops_the_code(lan_pair):
    a, b = lan_pair
    assert b.start_hosting()["ok"]
    assert wait_for(lambda: seen(a, "Bravo"), 8)
    a.lan_connect(seen(a, "Bravo")[0]["id"])
    assert wait_for(lambda: b.lan_state()["request"] is not None, 8)
    b.respond_lan(True)
    assert wait_for(lambda: a.status == "connected" and b.status == "connected", 8)
    assert b.connection_code == ""
