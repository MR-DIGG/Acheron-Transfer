"""Connection codes survive a round trip and catch typos."""

import pytest

from acheron.core.connection_code import ConnectionCode
from acheron.core.crypto import CIPHER_AES, generate_pairing_secret


def test_round_trip():
    code = ConnectionCode("203.0.113.7", 47600, generate_pairing_secret(), CIPHER_AES)
    back = ConnectionCode.decode(code.encode())
    assert (back.public_ip, back.port, back.pairing_secret, back.cipher) == \
           (code.public_ip, code.port, code.pairing_secret, code.cipher)


def test_lowercase_and_spaces_are_accepted():
    code = ConnectionCode("198.51.100.20", 50000, generate_pairing_secret())
    text = " " + code.encode().lower().replace("-", " ") + " "
    assert ConnectionCode.decode(text).port == 50000


def test_mistyped_code_is_rejected():
    text = ConnectionCode("198.51.100.20", 50000, generate_pairing_secret()).encode()
    swapped = text[:5] + ("A" if text[5] != "A" else "B") + text[6:]
    with pytest.raises(ValueError):
        ConnectionCode.decode(swapped)
