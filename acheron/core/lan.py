"""Find other computers running Acheron Transfer on the same local network.

Every running copy (unless hidden in Settings) broadcasts a small UDP beacon
every couple of seconds: its name, a random id for this run, and the TCP port
it accepts local connections on. Every copy listens for those beacons and keeps
a list of who it heard from recently.

Clicking a computer in that list opens a TCP connection to it and runs the
normal handshake, but with a fixed, public pairing secret, because there is no
code to share. That still encrypts the link, but it doesn't prove who is on the
other end, so:

* the other computer always asks its person to Accept or Decline, and
* both screens show the same safety number, which differs if anyone on the
  network tried to sit in the middle.

The beacon holds nothing secret. Hiding this computer stops the beacon and
refuses local connections; the list of others still works.
"""

from __future__ import annotations

import ipaddress
import json
import os
import socket
import threading
import time
from hashlib import sha256
from typing import Callable, Dict, List, Optional, Tuple

DISCOVERY_PORT = 47602            # UDP beacons
LAN_TCP_PORT = 47601              # TCP, local connection requests
BEACON_EVERY = 2.0
PEER_TTL = 7.0                    # forget a computer this long after its last beacon
MAGIC = "acheron-lan"
VERSION = 1
LAN_SECRET = sha256(b"acheron-transfer lan v1").digest()[:24]   # public on purpose, see above


def device_name() -> str:
    name = (os.environ.get("COMPUTERNAME") or socket.gethostname() or "Computer").strip()
    return name[:40] or "Computer"


def _local_ipv4s() -> List[str]:
    found = set()
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            found.add(ip)
    except OSError:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))      # no packet is sent
            found.add(s.getsockname()[0])
        finally:
            s.close()
    except OSError:
        pass
    out = []
    for ip in found:
        try:
            a = ipaddress.IPv4Address(ip)
        except ValueError:
            continue
        if a.is_private and not a.is_loopback:
            out.append(ip)
    return sorted(out)


def broadcast_targets(port: int = DISCOVERY_PORT) -> List[Tuple[str, int]]:
    """The general broadcast address plus each local subnet's (assuming /24,
    which almost every home network uses). Some Windows setups only send the
    general one out of a single network adapter."""
    targets = [("255.255.255.255", port)]
    for ip in _local_ipv4s():
        targets.append((ip.rsplit(".", 1)[0] + ".255", port))
    return targets


class LanService:
    """Beacons, the list of computers heard, and the local-connection listener.

    on_connection(conn, addr) is called in its own thread for every accepted
    TCP connection while this computer is visible; it owns the socket."""

    def __init__(self, on_connection: Callable, busy: Callable[[], bool],
                 name: Optional[str] = None,
                 discovery_port: int = DISCOVERY_PORT, tcp_port: int = LAN_TCP_PORT,
                 targets: Optional[List[Tuple[str, int]]] = None,
                 visible: bool = True):
        self.on_connection = on_connection
        self.busy = busy
        self.name = name or device_name()
        self.id = os.urandom(8).hex()
        self.discovery_port = discovery_port
        self.tcp_port = tcp_port
        self._targets = targets
        self.visible = visible
        self.available = False          # could bind the beacon port
        self.error = ""
        self._peers: Dict[str, dict] = {}
        self._lock = threading.Lock()
        self._running = False
        self._udp: Optional[socket.socket] = None
        self._tcp: Optional[socket.socket] = None

    # -- lifecycle ------------------------------------------------------------
    def start(self) -> "LanService":
        self._running = True
        try:
            tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                tcp.bind(("0.0.0.0", self.tcp_port))
            except OSError:
                tcp.bind(("0.0.0.0", 0))
            tcp.listen(4)
            self._tcp = tcp
            self.tcp_port = tcp.getsockname()[1]
            udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            udp.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            udp.bind(("", self.discovery_port))
            udp.settimeout(0.5)
            self._udp = udp
            self.available = True
        except OSError as exc:
            self.error = f"local network list unavailable: {exc}"
            self.available = self._udp is not None
        for target in (self._rx_loop, self._tx_loop, self._accept_loop):
            threading.Thread(target=target, daemon=True).start()
        return self

    def stop(self):
        self._running = False
        self._send_beacon(bye=True)
        for s in (self._udp, self._tcp):
            try:
                if s:
                    s.close()
            except OSError:
                pass

    def set_visible(self, visible: bool):
        visible = bool(visible)
        if self.visible and not visible:
            self._send_beacon(bye=True)     # drop off other lists at once
        self.visible = visible
        if visible:
            self._send_beacon()

    # -- the list -------------------------------------------------------------
    def peers(self) -> List[dict]:
        now = time.time()
        with self._lock:
            for pid in [k for k, v in self._peers.items() if now - v["seen"] > PEER_TTL]:
                del self._peers[pid]
            out = [dict(v) for v in self._peers.values()]
        out.sort(key=lambda p: p["name"].lower())
        for p in out:
            p.pop("seen", None)
        return out

    def find(self, peer_id: str) -> Optional[dict]:
        for p in self.peers():
            if p["id"] == peer_id:
                return p
        return None

    # -- beacons --------------------------------------------------------------
    def _beacon(self, bye: bool = False) -> bytes:
        return json.dumps({"app": MAGIC, "v": VERSION, "id": self.id, "name": self.name,
                           "port": self.tcp_port, "busy": bool(self.busy()),
                           "bye": bye}).encode("utf-8")

    def _send_beacon(self, bye: bool = False):
        if not self._udp or (not self.visible and not bye):
            return
        data = self._beacon(bye)
        for target in (self._targets or broadcast_targets(self.discovery_port)):
            try:
                self._udp.sendto(data, target)
            except OSError:
                pass

    def _tx_loop(self):
        while self._running:
            self._send_beacon()
            time.sleep(BEACON_EVERY)

    def _rx_loop(self):
        while self._running and self._udp:
            try:
                data, addr = self._udp.recvfrom(2048)
            except socket.timeout:
                continue
            except OSError:
                if not self._running:
                    return
                time.sleep(0.5)
                continue
            self._heard(data, addr[0])

    def _heard(self, data: bytes, ip: str):
        try:
            msg = json.loads(data.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return
        if not isinstance(msg, dict) or msg.get("app") != MAGIC:
            return
        pid = str(msg.get("id") or "")[:32]
        if not pid or pid == self.id:
            return
        with self._lock:
            if msg.get("bye"):
                self._peers.pop(pid, None)
                return
            try:
                port = int(msg.get("port"))
            except (TypeError, ValueError):
                return
            if not 0 < port < 65536:
                return
            name = "".join(c for c in str(msg.get("name") or "") if c.isprintable())[:40] or "Computer"
            self._peers[pid] = {"id": pid, "name": name, "ip": ip, "port": port,
                                "busy": bool(msg.get("busy")), "seen": time.time()}

    # -- local connection requests -------------------------------------------
    def _accept_loop(self):
        while self._running and self._tcp:
            try:
                conn, addr = self._tcp.accept()
            except OSError:
                if not self._running:
                    return
                time.sleep(0.5)
                continue
            if not self.visible:
                conn.close()
                continue
            threading.Thread(target=self.on_connection, args=(conn, addr), daemon=True).start()
