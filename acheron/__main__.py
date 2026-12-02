"""Start Acheron Transfer: ``python -m acheron`` (also the entry point of the built exe)."""

import os
import sys

# Allow running this file directly (e.g. from the Windows start-up entry),
# not only as ``python -m acheron``.
_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from acheron.app.server import main  # noqa: E402

if __name__ == "__main__":
    main()
