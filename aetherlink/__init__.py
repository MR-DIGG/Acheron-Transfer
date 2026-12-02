"""AetherLink secure file-tunnel core.

A dependency-light Python package implementing an authenticated, forward-secret
encrypted channel and a chunked file-transfer protocol used by both the
user-facing Station app and the endpoint Node app.
"""

__version__ = "1.2.0"
PROTOCOL_VERSION = 1

from .crypto import HandshakeState, Session, CipherSuite  # noqa: E402,F401
from .connection_code import ConnectionCode  # noqa: E402,F401
