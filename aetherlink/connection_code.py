"""Self-contained connection code the user copies from Node to Station.

A code encodes everything needed to reach and authenticate a peer with no
third-party server: protocol version, public IP + port, cipher choice, and the
out-of-band pairing secret. It is Crockford-base32 encoded, CRC-guarded, and
grouped with dashes for readability, e.g.::

    AETH-1K7Q-9F2M-...-X3
"""

from __future__ import annotations

import ipaddress
import struct
import zlib
from dataclasses import dataclass

from .crypto import CIPHER_AES, CIPHER_CHACHA

_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"  # Crockford base32
_DECODE = {c: i for i, c in enumerate(_ALPHABET)}
_CIPHERS = {0: CIPHER_CHACHA, 1: CIPHER_AES}
_CIPHERS_REV = {v: k for k, v in _CIPHERS.items()}
MAGIC = b"AL"


def _b32encode(data: bytes) -> str:
    num = int.from_bytes(data, "big")
    bits = len(data) * 8
    out = []
    for shift in range(((bits + 4) // 5 - 1) * 5, -1, -5):
        out.append(_ALPHABET[(num >> shift) & 0x1F])
    return "".join(out)


def _b32decode(text: str, nbytes: int) -> bytes:
    num = 0
    for ch in text:
        num = (num << 5) | _DECODE[ch]
    return num.to_bytes(nbytes, "big") if nbytes else num.to_bytes((num.bit_length() + 7) // 8, "big")


@dataclass
class ConnectionCode:
    public_ip: str
    port: int
    pairing_secret: bytes
    cipher: str = CIPHER_CHACHA
    version: int = 1

    def encode(self) -> str:
        ip_bytes = ipaddress.IPv4Address(self.public_ip).packed
        cipher_id = _CIPHERS_REV[self.cipher]
        payload = (
            MAGIC
            + bytes([self.version, cipher_id])
            + ip_bytes
            + struct.pack(">H", self.port)
            + self.pairing_secret
        )
        crc = struct.pack(">I", zlib.crc32(payload) & 0xFFFFFFFF)
        raw = payload + crc
        text = _b32encode(raw)
        groups = [text[i:i + 4] for i in range(0, len(text), 4)]
        return "-".join(groups)

    @classmethod
    def decode(cls, code: str) -> "ConnectionCode":
        cleaned = code.strip().upper().replace("-", "").replace(" ", "")
        cleaned = cleaned.replace("O", "0").replace("I", "1").replace("L", "1")
        # payload = 2 magic +1 ver +1 cipher +4 ip +2 port + secret; secret len
        # is whatever remains before the 4-byte CRC.
        try:
            num = 0
            for ch in cleaned:
                num = (num << 5) | _DECODE[ch]
        except KeyError as exc:
            raise ValueError(f"invalid character in code: {exc}") from None
        # Derive byte length from actual magnitude; a corrupted code that sets
        # extra high bits simply yields a longer buffer whose CRC fails cleanly
        # (rather than raising OverflowError).
        min_bytes = (len(cleaned) * 5) // 8
        byte_len = max(min_bytes, (num.bit_length() + 7) // 8)
        raw = num.to_bytes(byte_len, "big")
        if len(raw) < 2 + 1 + 1 + 4 + 2 + 16 + 4:
            raise ValueError("code too short")
        payload, crc = raw[:-4], raw[-4:]
        if struct.pack(">I", zlib.crc32(payload) & 0xFFFFFFFF) != crc:
            raise ValueError("checksum mismatch - code was mistyped")
        if payload[:2] != MAGIC:
            raise ValueError("not an AetherLink code")
        version = payload[2]
        cipher = _CIPHERS.get(payload[3], CIPHER_CHACHA)
        ip = str(ipaddress.IPv4Address(payload[4:8]))
        (port,) = struct.unpack(">H", payload[8:10])
        secret = payload[10:]
        return cls(public_ip=ip, port=port, pairing_secret=secret,
                   cipher=cipher, version=version)
