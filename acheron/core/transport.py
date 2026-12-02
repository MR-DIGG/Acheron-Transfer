"""Connection setup: sockets + handshake + UPnP, tying the core together.

`host()` opens a listening socket (optionally UPnP-mapped), returns a
ConnectionCode to share, waits for one peer, and runs the responder handshake.
`join()` dials a ConnectionCode and runs the initiator handshake. Both return a
ready `(socket, Session)` pair the transfer layer can drive.
"""

from __future__ import annotations

import ipaddress
import socket
from dataclasses import dataclass
from typing import Optional

from .connection_code import ConnectionCode
from .crypto import (CIPHER_CHACHA, HandshakeState, Session,
                     generate_pairing_secret)
from .protocol import read_exact
from .upnp import UPnPClient, public_ip_fallback

HANDSHAKE_TIMEOUT = 30.0


@dataclass
class HostHandle:
    listen_sock: socket.socket
    code: ConnectionCode
    port: int
    upnp: Optional[UPnPClient]
    external_mapped: bool
    double_nat: bool = False
    advertised: bool = False    # user overrode the IP in the code (e.g. VPN)


def detect_vpn_ip() -> Optional[str]:
    """Best-effort detection of a Tailscale-style mesh-VPN interface.

    Tailscale assigns addresses from the CGNAT range 100.64.0.0/10 and runs a
    resolver at 100.100.100.100. A connected UDP socket toward that address
    routes via the Tailscale interface when one is up, exposing our VPN IP —
    with no packets actually sent. Returns None when no such interface exists.
    """
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.settimeout(1.0)
            s.connect(("100.100.100.100", 53))
            ip = s.getsockname()[0]
        finally:
            s.close()
        if ipaddress.ip_address(ip) in ipaddress.ip_network("100.64.0.0/10"):
            return ip
    except OSError:
        pass
    return None


def open_host(preferred_port: int = 47600, use_upnp: bool = True,
              cipher: str = CIPHER_CHACHA,
              on_status=None, advertise_ip: str = "") -> HostHandle:
    """Bind a listener and produce a shareable ConnectionCode."""
    def status(msg):
        if on_status:
            on_status(msg)

    ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        ls.bind(("0.0.0.0", preferred_port))
    except OSError:
        ls.bind(("0.0.0.0", 0))  # let the OS pick a free port
    port = ls.getsockname()[1]
    ls.listen(1)

    upnp = None
    external_mapped = False
    public_ip = None
    if use_upnp:
        status("Discovering router (UPnP)...")
        try:
            upnp = UPnPClient()
            if upnp.setup():
                public_ip = upnp.external_ip()
                external_mapped = upnp.add_mapping(port, port, "AetherLink")
                status("Port opened automatically." if external_mapped
                       else "Router found but mapping failed.")
            else:
                status("No UPnP router; will use manual/public IP.")
        except Exception:
            status("UPnP unavailable; will use manual/public IP.")
    double_nat = False
    if not public_ip:
        public_ip = public_ip_fallback() or "0.0.0.0"
    else:
        # UPnP answered with the router's WAN address. If that address is
        # itself private, the router sits behind another NAT (double NAT /
        # carrier-grade NAT) and no port mapping here can make us reachable.
        try:
            if ipaddress.ip_address(public_ip).is_private:
                double_nat = True
                status("Warning: your router's WAN address is private (double "
                       "NAT / CGNAT). Inbound connections will likely fail - "
                       "have the other side host instead.")
                real = public_ip_fallback()
                if real:
                    public_ip = real
        except ValueError:
            pass

    # Manual override: the user told us which address to put in the code
    # (typically a mesh-VPN address like Tailscale's 100.x.y.z, which works
    # even behind CGNAT). Reachability warnings don't apply to it.
    advertised = False
    if advertise_ip:
        try:
            ipaddress.IPv4Address(advertise_ip)
            public_ip = advertise_ip
            advertised = True
            double_nat = False
            status(f"Code will advertise {advertise_ip} (manual override from settings).")
        except (ipaddress.AddressValueError, ValueError):
            status(f"Ignoring invalid advertised address {advertise_ip!r}; using auto-detect.")

    secret = generate_pairing_secret()
    code = ConnectionCode(public_ip=public_ip, port=port,
                          pairing_secret=secret, cipher=cipher)
    return HostHandle(listen_sock=ls, code=code, port=port,
                      upnp=upnp, external_mapped=external_mapped,
                      double_nat=double_nat, advertised=advertised)


def accept_peer(handle: HostHandle):
    """Block for one incoming peer and complete the responder handshake."""
    handle.listen_sock.settimeout(None)
    conn, addr = handle.listen_sock.accept()
    conn.settimeout(HANDSHAKE_TIMEOUT)
    hs = HandshakeState(is_initiator=False,
                        pairing_secret=handle.code.pairing_secret,
                        cipher=handle.code.cipher)
    msg1 = read_exact(conn, 32 + 16)
    msg2 = hs.read(msg1)
    conn.sendall(msg2)
    msg3 = read_exact(conn, 32)
    hs.read(msg3)
    session = hs.session()
    conn.settimeout(None)
    return conn, session, addr


def join(code: ConnectionCode, timeout: float = 15.0):
    """Dial a host and complete the initiator handshake."""
    conn = socket.create_connection((code.public_ip, code.port), timeout=timeout)
    conn.settimeout(HANDSHAKE_TIMEOUT)
    hs = HandshakeState(is_initiator=True, pairing_secret=code.pairing_secret,
                        cipher=code.cipher)
    conn.sendall(hs.start())
    msg2 = read_exact(conn, 32 + 16 + 32)
    msg3 = hs.read(msg2)
    conn.sendall(msg3)
    session = hs.session()
    conn.settimeout(None)
    return conn, session


def close_host(handle: HostHandle) -> None:
    try:
        if handle.upnp and handle.external_mapped:
            handle.upnp.delete_mapping(handle.port)
    except Exception:
        pass
    try:
        handle.listen_sock.close()
    except Exception:
        pass
