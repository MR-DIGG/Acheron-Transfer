"""The handshake and the encrypted session."""

import pytest

from acheron.core.crypto import (CIPHER_AES, CIPHER_CHACHA, HandshakeError,
                                 HandshakeState, generate_pairing_secret)


def handshake(secret_i, secret_r, cipher=CIPHER_CHACHA):
    init = HandshakeState(is_initiator=True, pairing_secret=secret_i, cipher=cipher)
    resp = HandshakeState(is_initiator=False, pairing_secret=secret_r, cipher=cipher)
    msg2 = resp.read(init.start())
    msg3 = init.read(msg2)
    resp.read(msg3)
    return init.session(), resp.session()


@pytest.mark.parametrize("cipher", [CIPHER_CHACHA, CIPHER_AES])
def test_both_sides_agree_and_can_talk(cipher):
    a, b = handshake(*[generate_pairing_secret()] * 2, cipher=cipher)
    assert b.decrypt(a.encrypt(b"hello across the river")) == b"hello across the river"
    assert a.decrypt(b.encrypt(b"and back")) == b"and back"


def test_wrong_connection_code_is_rejected():
    with pytest.raises(HandshakeError):
        handshake(generate_pairing_secret(), generate_pairing_secret())


def test_tampered_message_is_rejected():
    a, b = handshake(*[generate_pairing_secret()] * 2)
    sealed = bytearray(a.encrypt(b"secret"))
    sealed[0] ^= 1
    with pytest.raises(Exception):
        b.decrypt(bytes(sealed))
