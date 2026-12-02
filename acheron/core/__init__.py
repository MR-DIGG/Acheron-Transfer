"""Acheron Transfer core: the authenticated, forward-secret encrypted channel
and the chunked file-transfer protocol the app is built on.

Note: the wire-protocol labels and the settings folder still say "AetherLink"
(the app's earlier name) on purpose, so older copies stay compatible and
existing settings are kept.
"""

from acheron import __version__  # noqa: F401
PROTOCOL_VERSION = 1

from .crypto import HandshakeState, Session, CipherSuite  # noqa: E402,F401
from .connection_code import ConnectionCode  # noqa: E402,F401
