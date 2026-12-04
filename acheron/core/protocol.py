"""Wire framing and message types layered on top of a :class:`Session`.

Frame on the wire::

    [ 4-byte big-endian length ][ AEAD ciphertext ]

The ciphertext, once opened, is an application frame::

    [ 1-byte type ][ body ]

Types:
    0x01 CONTROL   body = UTF-8 JSON (handshake-agnostic control messages)
    0x02 DATA      body = 2-byte file index || raw chunk bytes
    0x03 FILE_DONE body = 2-byte file index || 32-byte BLAKE2b digest
    0x04 KEEPALIVE body = empty
    0x05 DATA      like 0x02, but a 4-byte file index (files past number 65,535)
    0x06 FILE_DONE like 0x03, but a 4-byte file index

Control message ``op`` values: ``manifest``, ``accept``, ``decline``,
``complete``, ``error``, ``hello``.
"""

from __future__ import annotations

import json
import struct
from typing import Tuple

from .crypto import Session

MAX_FRAME = 8 * 1024 * 1024  # hard cap to bound memory on a hostile peer

T_CONTROL = 0x01
T_DATA = 0x02
T_FILE_DONE = 0x03
T_KEEPALIVE = 0x04
T_DATA_WIDE = 0x05
T_FILE_DONE_WIDE = 0x06

SHORT_INDEX_MAX = 0xFFFF


class ProtocolError(Exception):
    pass


def read_exact(sock, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("connection closed by peer")
        buf.extend(chunk)
    return bytes(buf)


def send_frame(sock, session: Session, ftype: int, body: bytes) -> None:
    plaintext = bytes([ftype]) + body
    ct = session.encrypt(plaintext)
    sock.sendall(struct.pack(">I", len(ct)) + ct)


def recv_frame(sock, session: Session) -> Tuple[int, bytes]:
    header = read_exact(sock, 4)
    (length,) = struct.unpack(">I", header)
    if length == 0 or length > MAX_FRAME:
        raise ProtocolError(f"illegal frame length {length}")
    ct = read_exact(sock, length)
    plaintext = session.decrypt(ct)
    if not plaintext:
        raise ProtocolError("empty frame")
    return plaintext[0], plaintext[1:]


# -- convenience for typed frames --------------------------------------------
def send_control(sock, session: Session, obj: dict) -> None:
    send_frame(sock, session, T_CONTROL, json.dumps(obj).encode("utf-8"))


def send_data(sock, session: Session, file_index: int, chunk: bytes) -> None:
    # Files past index 65,535 use the wide frame; older peers only ever see the
    # short one, so crossings that fit in 2 bytes stay compatible with them.
    if file_index <= SHORT_INDEX_MAX:
        send_frame(sock, session, T_DATA, struct.pack(">H", file_index) + chunk)
    else:
        send_frame(sock, session, T_DATA_WIDE, struct.pack(">I", file_index) + chunk)


def send_file_done(sock, session: Session, file_index: int, digest: bytes) -> None:
    if file_index <= SHORT_INDEX_MAX:
        send_frame(sock, session, T_FILE_DONE, struct.pack(">H", file_index) + digest)
    else:
        send_frame(sock, session, T_FILE_DONE_WIDE, struct.pack(">I", file_index) + digest)


def parse_data(body: bytes, wide: bool = False) -> Tuple[int, bytes]:
    n = 4 if wide else 2
    if len(body) < n:
        raise ProtocolError("short DATA frame")
    (idx,) = struct.unpack(">I" if wide else ">H", body[:n])
    return idx, body[n:]


def parse_file_done(body: bytes, wide: bool = False) -> Tuple[int, bytes]:
    n = 4 if wide else 2
    if len(body) != n + 32:
        raise ProtocolError("bad FILE_DONE frame")
    (idx,) = struct.unpack(">I" if wide else ">H", body[:n])
    return idx, body[n:]
