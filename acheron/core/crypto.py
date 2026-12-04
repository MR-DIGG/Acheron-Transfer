"""Authenticated, forward-secret channel for AetherLink.

Design
------
Two peers establish a session over an untrusted network. Out of band (via the
connection code the user copies) they share a high-entropy ``pairing_secret``.
This secret is mixed into the key schedule, so a network attacker who does not
know it cannot derive the session keys nor complete the key-confirmation step.
That gives mutual authentication and defeats man-in-the-middle attacks, while
fresh ephemeral X25519 keys on both sides provide forward secrecy.

Handshake (initiator = the joining side, responder = the hosting side)::

    initiator -> responder :  e_pub_i (32) || nonce_i (16)
    responder -> initiator :  e_pub_r (32) || nonce_r (16) || confirm_r (32)
    initiator -> responder :  confirm_i (32)

Key schedule::

    dh   = X25519(e_priv, e_pub_peer)
    prk  = HKDF-Extract(salt=pairing_secret, ikm = dh || nonce_i || nonce_r)
    k_i2r    = HKDF-Expand(prk, "aetherlink/v1 i2r", 32)
    k_r2i    = HKDF-Expand(prk, "aetherlink/v1 r2i", 32)
    k_confirm= HKDF-Expand(prk, "aetherlink/v1 confirm", 32)

    transcript = e_pub_i || e_pub_r || nonce_i || nonce_r
    confirm_r  = HMAC-SHA256(k_confirm, b"R" || transcript)
    confirm_i  = HMAC-SHA256(k_confirm, b"I" || transcript)

Each side recomputes and verifies the peer's confirm value in constant time.

Records are sealed with an AEAD (ChaCha20-Poly1305 by default, AES-256-GCM
optional). Each direction has its own key and a monotonic 96-bit counter used
as the nonce, so nonces never repeat within a session.
"""

from __future__ import annotations

import hmac
import os
import struct
from dataclasses import dataclass
from hashlib import sha256
from typing import Optional

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF, HKDFExpand

PAIRING_SECRET_BYTES = 24  # 192 bits of out-of-band entropy
NONCE_BYTES = 16
KEY_BYTES = 32
TAG_BYTES = 16

CIPHER_CHACHA = "chacha20-poly1305"
CIPHER_AES = "aes-256-gcm"


class HandshakeError(Exception):
    """Raised when the peer fails authentication or the handshake is malformed."""


class CipherSuite:
    """Wraps an AEAD cipher chosen by name."""

    def __init__(self, name: str, key: bytes):
        self.name = name
        if name == CIPHER_CHACHA:
            self._aead = ChaCha20Poly1305(key)
        elif name == CIPHER_AES:
            self._aead = AESGCM(key)
        else:
            raise ValueError(f"unknown cipher suite: {name}")

    def seal(self, nonce: bytes, plaintext: bytes, aad: bytes = b"") -> bytes:
        return self._aead.encrypt(nonce, plaintext, aad)

    def open(self, nonce: bytes, ciphertext: bytes, aad: bytes = b"") -> bytes:
        return self._aead.decrypt(nonce, ciphertext, aad)


def _hkdf_extract(salt: bytes, ikm: bytes) -> bytes:
    # HKDF-Extract == HMAC(salt, ikm) with SHA-256.
    return hmac.new(salt, ikm, sha256).digest()


def _hkdf_expand(prk: bytes, info: bytes, length: int = KEY_BYTES) -> bytes:
    return HKDFExpand(algorithm=hashes.SHA256(), length=length, info=info).derive(prk)


def generate_pairing_secret() -> bytes:
    return os.urandom(PAIRING_SECRET_BYTES)


@dataclass
class _Keys:
    k_send: bytes
    k_recv: bytes
    k_confirm: bytes


class HandshakeState:
    """Drives one side of the handshake and yields a :class:`Session`.

    Usage (bytes in / bytes out; the caller owns the socket)::

        hs = HandshakeState(is_initiator=True, pairing_secret=secret)
        msg1 = hs.start()                 # initiator only
        # send msg1, receive msg2
        msg3 = hs.read(msg2)              # returns msg3 to send (or b"")
        session = hs.session()

    Responder::

        hs = HandshakeState(is_initiator=False, pairing_secret=secret)
        # receive msg1
        msg2 = hs.read(msg1)             # returns msg2 to send
        # receive msg3
        hs.read(msg3)                    # returns b""
        session = hs.session()
    """

    def __init__(
        self,
        is_initiator: bool,
        pairing_secret: bytes,
        cipher: str = CIPHER_CHACHA,
        _ephemeral: Optional[X25519PrivateKey] = None,
    ):
        if len(pairing_secret) < 16:
            raise ValueError("pairing_secret must be at least 128 bits")
        self.is_initiator = is_initiator
        self.pairing_secret = pairing_secret
        self.cipher = cipher
        self._priv = _ephemeral or X25519PrivateKey.generate()
        self._my_pub = self._priv.public_key().public_bytes_raw()
        self._my_nonce = os.urandom(NONCE_BYTES)
        self._peer_pub: Optional[bytes] = None
        self._peer_nonce: Optional[bytes] = None
        self._keys: Optional[_Keys] = None
        self._done = False

    # -- initiator entry point ------------------------------------------------
    def start(self) -> bytes:
        if not self.is_initiator:
            raise HandshakeError("only the initiator calls start()")
        return self._my_pub + self._my_nonce

    # -- state machine --------------------------------------------------------
    def read(self, data: bytes) -> bytes:
        if self.is_initiator:
            return self._initiator_read(data)
        return self._responder_read(data)

    def _responder_read(self, data: bytes) -> bytes:
        if self._peer_pub is None:
            # msg1 from initiator
            if len(data) != KEY_BYTES + NONCE_BYTES:
                raise HandshakeError("bad handshake message 1")
            self._peer_pub = data[:KEY_BYTES]
            self._peer_nonce = data[KEY_BYTES:]
            self._derive(initiator_pub=self._peer_pub, responder_pub=self._my_pub,
                         nonce_i=self._peer_nonce, nonce_r=self._my_nonce)
            confirm_r = self._confirm(b"R")
            return self._my_pub + self._my_nonce + confirm_r
        else:
            # msg3 from initiator
            if len(data) != KEY_BYTES:
                raise HandshakeError("bad handshake message 3")
            expected = self._confirm(b"I")
            if not hmac.compare_digest(expected, data):
                raise HandshakeError("peer authentication failed (wrong pairing secret?)")
            self._done = True
            return b""

    def _initiator_read(self, data: bytes) -> bytes:
        # msg2 from responder
        if len(data) != KEY_BYTES + NONCE_BYTES + KEY_BYTES:
            raise HandshakeError("bad handshake message 2")
        self._peer_pub = data[:KEY_BYTES]
        self._peer_nonce = data[KEY_BYTES:KEY_BYTES + NONCE_BYTES]
        confirm_r = data[KEY_BYTES + NONCE_BYTES:]
        self._derive(initiator_pub=self._my_pub, responder_pub=self._peer_pub,
                     nonce_i=self._my_nonce, nonce_r=self._peer_nonce)
        expected = self._confirm(b"R")
        if not hmac.compare_digest(expected, confirm_r):
            raise HandshakeError("peer authentication failed (wrong pairing secret?)")
        self._done = True
        return self._confirm(b"I")

    # -- key schedule ---------------------------------------------------------
    def _derive(self, initiator_pub: bytes, responder_pub: bytes,
                nonce_i: bytes, nonce_r: bytes) -> None:
        peer_pub = X25519PublicKey.from_public_bytes(self._peer_pub)
        dh = self._priv.exchange(peer_pub)
        prk = _hkdf_extract(salt=self.pairing_secret, ikm=dh + nonce_i + nonce_r)
        k_i2r = _hkdf_expand(prk, b"aetherlink/v1 i2r")
        k_r2i = _hkdf_expand(prk, b"aetherlink/v1 r2i")
        k_confirm = _hkdf_expand(prk, b"aetherlink/v1 confirm")
        self._transcript = initiator_pub + responder_pub + nonce_i + nonce_r
        if self.is_initiator:
            self._keys = _Keys(k_send=k_i2r, k_recv=k_r2i, k_confirm=k_confirm)
        else:
            self._keys = _Keys(k_send=k_r2i, k_recv=k_i2r, k_confirm=k_confirm)

    def _confirm(self, tag: bytes) -> bytes:
        assert self._keys is not None
        return hmac.new(self._keys.k_confirm, tag + self._transcript, sha256).digest()

    # -- result ---------------------------------------------------------------
    def session(self) -> "Session":
        if not self._done or self._keys is None:
            raise HandshakeError("handshake not complete")
        return Session(
            cipher=self.cipher,
            key_send=self._keys.k_send,
            key_recv=self._keys.k_recv,
            peer_fingerprint=fingerprint(self._peer_pub),
            safety_number=safety_number(self._transcript),
        )


def fingerprint(pub: bytes) -> str:
    """Short human-comparable fingerprint of a public key."""
    h = sha256(pub).hexdigest().upper()
    return "-".join(h[i:i + 4] for i in range(0, 16, 4))


def safety_number(transcript: bytes) -> str:
    """12 digits both sides compute from the same handshake. Anyone sitting in
    the middle would have run two different handshakes, so the numbers on the
    two screens would differ."""
    n = int.from_bytes(sha256(b"acheron safety v1" + transcript).digest()[:8], "big") % 10**12
    s = f"{n:012d}"
    return " ".join(s[i:i + 4] for i in range(0, 12, 4))


class Session:
    """A live encrypted session. Sequenced AEAD records, per-direction keys."""

    def __init__(self, cipher: str, key_send: bytes, key_recv: bytes,
                 peer_fingerprint: str = "", safety_number: str = ""):
        self.cipher_name = cipher
        self._send = CipherSuite(cipher, key_send)
        self._recv = CipherSuite(cipher, key_recv)
        self._send_ctr = 0
        self._recv_ctr = 0
        self.peer_fingerprint = peer_fingerprint
        self.safety_number = safety_number

    @staticmethod
    def _nonce(counter: int) -> bytes:
        # 96-bit nonce: 4 zero bytes || 64-bit big-endian counter.
        return b"\x00\x00\x00\x00" + struct.pack(">Q", counter)

    def encrypt(self, plaintext: bytes, aad: bytes = b"") -> bytes:
        nonce = self._nonce(self._send_ctr)
        self._send_ctr += 1
        return self._send.seal(nonce, plaintext, aad)

    def decrypt(self, ciphertext: bytes, aad: bytes = b"") -> bytes:
        nonce = self._nonce(self._recv_ctr)
        self._recv_ctr += 1
        return self._recv.open(nonce, ciphertext, aad)
