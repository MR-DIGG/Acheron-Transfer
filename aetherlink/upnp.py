"""Minimal, dependency-free UPnP IGD client for automatic port mapping.

Discovers an Internet Gateway Device via SSDP, reads its control URL, and adds a
TCP port mapping so the Node is reachable from the public internet without the
user configuring their router. Falls back gracefully (returns None) when UPnP is
unavailable, in which case the app instructs the user to forward a port manually.
"""

from __future__ import annotations

import re
import socket
import urllib.request
from dataclasses import dataclass
from typing import Optional
from urllib.parse import urlparse

SSDP_ADDR = "239.255.255.250"
SSDP_PORT = 1900
_SEARCH_TARGETS = [
    "urn:schemas-upnp-org:device:InternetGatewayDevice:1",
    "urn:schemas-upnp-org:service:WANIPConnection:1",
    "urn:schemas-upnp-org:service:WANPPPConnection:1",
]


@dataclass
class Gateway:
    control_url: str
    service_type: str


def _discover(timeout: float = 2.5) -> Optional[str]:
    for st in _SEARCH_TARGETS:
        msg = "\r\n".join([
            "M-SEARCH * HTTP/1.1",
            f"HOST: {SSDP_ADDR}:{SSDP_PORT}",
            'MAN: "ssdp:discover"',
            "MX: 2",
            f"ST: {st}",
            "", "",
        ]).encode()
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.settimeout(timeout)
        try:
            s.sendto(msg, (SSDP_ADDR, SSDP_PORT))
            while True:
                data, _ = s.recvfrom(65507)
                m = re.search(rb"LOCATION:\s*(\S+)", data, re.IGNORECASE)
                if m:
                    return m.group(1).decode()
        except (socket.timeout, OSError):
            continue
        finally:
            s.close()
    return None


def _get_gateway(location: str) -> Optional[Gateway]:
    try:
        xml = urllib.request.urlopen(location, timeout=3).read().decode(errors="ignore")
    except Exception:
        return None
    base = urlparse(location)
    root = f"{base.scheme}://{base.netloc}"
    for svc in ("WANIPConnection", "WANPPPConnection"):
        m = re.search(
            r"<serviceType>([^<]*" + svc + r"[^<]*)</serviceType>.*?<controlURL>([^<]+)</controlURL>",
            xml, re.DOTALL | re.IGNORECASE)
        if m:
            ctrl = m.group(2)
            if not ctrl.startswith("http"):
                ctrl = root + (ctrl if ctrl.startswith("/") else "/" + ctrl)
            return Gateway(control_url=ctrl, service_type=m.group(1))
    return None


def _soap(gw: Gateway, action: str, body: str) -> Optional[str]:
    envelope = (
        '<?xml version="1.0"?>'
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
        's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
        f'<s:Body><u:{action} xmlns:u="{gw.service_type}">{body}'
        f'</u:{action}></s:Body></s:Envelope>'
    ).encode()
    req = urllib.request.Request(gw.control_url, data=envelope, headers={
        "Content-Type": 'text/xml; charset="utf-8"',
        "SOAPAction": f'"{gw.service_type}#{action}"',
    })
    try:
        return urllib.request.urlopen(req, timeout=4).read().decode(errors="ignore")
    except Exception:
        return None


def _local_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    finally:
        s.close()


class UPnPClient:
    def __init__(self):
        self.gateway: Optional[Gateway] = None

    def setup(self) -> bool:
        try:
            loc = _discover()
            if not loc:
                return False
            self.gateway = _get_gateway(loc)
            return self.gateway is not None
        except Exception:
            return False

    def external_ip(self) -> Optional[str]:
        if not self.gateway:
            return None
        resp = _soap(self.gateway, "GetExternalIPAddress", "")
        if not resp:
            return None
        m = re.search(r"<NewExternalIPAddress>([^<]+)</NewExternalIPAddress>", resp)
        return m.group(1) if m else None

    def add_mapping(self, external_port: int, internal_port: int,
                    description: str = "AetherLink", lease: int = 0) -> bool:
        if not self.gateway:
            return False
        internal = _local_ip()
        body = (
            "<NewRemoteHost></NewRemoteHost>"
            f"<NewExternalPort>{external_port}</NewExternalPort>"
            "<NewProtocol>TCP</NewProtocol>"
            f"<NewInternalPort>{internal_port}</NewInternalPort>"
            f"<NewInternalClient>{internal}</NewInternalClient>"
            "<NewEnabled>1</NewEnabled>"
            f"<NewPortMappingDescription>{description}</NewPortMappingDescription>"
            f"<NewLeaseDuration>{lease}</NewLeaseDuration>"
        )
        resp = _soap(self.gateway, "AddPortMapping", body)
        return resp is not None and "AddPortMappingResponse" in resp

    def delete_mapping(self, external_port: int) -> bool:
        if not self.gateway:
            return False
        body = (
            "<NewRemoteHost></NewRemoteHost>"
            f"<NewExternalPort>{external_port}</NewExternalPort>"
            "<NewProtocol>TCP</NewProtocol>"
        )
        resp = _soap(self.gateway, "DeletePortMapping", body)
        return resp is not None


def public_ip_fallback() -> Optional[str]:
    """Best-effort public IP via a stateless HTTP echo (no account needed)."""
    for url in ("https://api.ipify.org", "https://checkip.amazonaws.com"):
        try:
            return urllib.request.urlopen(url, timeout=4).read().decode().strip()
        except Exception:
            continue
    return None
