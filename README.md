<div align="center">

<img src="assets/icon.png" width="96" alt="Acheron Transfer icon">

# Acheron Transfer

**Send files straight from one PC to another, anywhere in the world.**<br>
End-to-end encrypted. No account, no cloud, no size limits.

[![Build](https://github.com/MR-DIGG/Acheron-Transfer/actions/workflows/build.yml/badge.svg)](https://github.com/MR-DIGG/Acheron-Transfer/actions/workflows/build.yml)
[![Latest release](https://img.shields.io/github/v/release/MR-DIGG/Acheron-Transfer?label=download&color=6b4f2a)](https://github.com/MR-DIGG/Acheron-Transfer/releases/latest)
![Windows](https://img.shields.io/badge/platform-Windows-3d2b1f)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-3d2b1f)
[![License: MIT](https://img.shields.io/badge/license-MIT-3d2b1f)](LICENSE)

<img src="docs/images/ferryman.gif" width="660" alt="The ferryman carrying files across the river one soul at a time while they transfer">

</div>

## Why Acheron Transfer

- **Direct.** Files go from your PC to theirs over one encrypted connection. Nothing is uploaded to a server, so there is no size limit and no waiting for an upload before the download can start.
- **Private.** Every session is protected with modern encryption (X25519 key exchange, ChaCha20-Poly1305 or AES-256-GCM). Only the two of you can read what is sent.
- **Checked.** Every file is fingerprinted on arrival, so a damaged or tampered file is caught instead of saved.
- **No setup.** One small program, no installer, no account. Your router's port is opened automatically when it allows it.
- **A ferryman, not a progress bar.** Every file is a soul waiting on the shore. A pixel-art ferryman carries them across one at a time, and his place on the river is how far the current file has got. The whole batch shows as a bar underneath, with a tick between files.
- **In your control.** Pause and resume both ends, turn back a single file, drag waiting files into a new order, or add more files mid-crossing. If the app closes or the link drops, you're offered to finish next time: delivered files are skipped and the half-sent one picks up where it stopped.
- **Same network, no code.** Computers on the same Wi-Fi find each other. Click Connect, the other person clicks Accept, and you're linked.

## Download

**[⬇ Download AcheronTransfer.exe](https://github.com/MR-DIGG/Acheron-Transfer/releases/latest/download/AcheronTransfer.exe)** (Windows 10 and 11)

Both people need the app. On the [Releases page](https://github.com/MR-DIGG/Acheron-Transfer/releases/latest) you'll also find `AcheronTransfer-Share.zip`, a ready-to-send copy with short instructions for the other person.

> **First launch:** the app isn't code-signed yet, so Windows SmartScreen shows a warning once. Click **More info → Run anyway**. When the firewall asks, click **Allow** (at least for Private networks): hosting and the local network list need it.

## How to use it

1. **Both** people open Acheron Transfer. It opens in your web browser.
2. **One person hosts:** *Connect → Host → Start Hosting*. A banner says whether the code will work. Green means you're good to go; if it's yellow or red it explains the fix, which is usually just to swap who hosts.
3. The host **sends their connection code** to the other person over a channel you trust (it contains the encryption key).
4. **The other person joins:** *Connect → Join*, paste the code, *Connect*.
   **Same Wi-Fi or network?** Skip the code: under *Connect → On this network*, click the other computer's **Connect**. The other person clicks **Accept**, and both screens show the same safety number you can compare.
5. Now **either of you** can send files from the *Send* tab. Each file joins the line as its own soul; pause, turn back or reorder them while they cross. Incoming files appear under *Receive* and land in your Downloads folder (you can change this in *Receive* or *Settings*).
6. *History* keeps the Soul Ledger: every crossing this session and what happened to each file.

<table>
  <tr>
    <td><img src="docs/images/screenshot-connect.png" alt="Connect screen: host or join"></td>
    <td><img src="docs/images/screenshot-send.png" alt="Send screen with the ferryman mid-crossing"></td>
  </tr>
  <tr>
    <td align="center"><sub>Connect: one hosts, one joins</sub></td>
    <td align="center"><sub>Send: the ferryman carries each file across, with speed and time left</sub></td>
  </tr>
</table>

## How it works

```
  Your PC                                                   Their PC
 ┌──────────────┐    one direct, end-to-end encrypted     ┌──────────────┐
 │  Acheron     │ ───────────── connection ─────────────▶ │  Acheron     │
 │  Transfer    │ ◀────────────────────────────────────── │  Transfer    │
 └──────────────┘      (no server in the middle)          └──────────────┘
```

- The **connection code** holds the host's address and a one-time secret. Both sides must prove they know that secret before any data flows, which stops anyone from sitting in the middle.
- Each session makes fresh keys, so past transfers stay unreadable even if a PC is compromised later (forward secrecy).
- Each file is checked with a BLAKE2b-256 digest when it arrives. A file that fails is sent again once; the sender only counts a file as delivered after the receiver confirms it.
- **On a local network** the computers find each other with a small broadcast (UDP port 47602) and connect on TCP port 47601. There's no code then, so the link is encrypted but anyone on the network could try to sit in the middle: the other person must click Accept, and both screens show a safety number that wouldn't match if someone did. Turn off *Show this computer on the local network* on public Wi-Fi.
- **Honest limits:** the host's network has to accept incoming connections (the app tries UPnP, or you can forward a port, or use a mesh VPN such as Tailscale). Some internet providers block this entirely (CGNAT); the app detects that and explains the workarounds.

All options are described in [docs/settings.md](docs/settings.md).

## For developers

Acheron Transfer is a small Python app. A local web server ([`acheron/app/server.py`](acheron/app/server.py)) serves the interface (plain HTML, CSS and JavaScript in [`acheron/app/ui`](acheron/app/ui)) and bridges it to the transfer engine in [`acheron/core`](acheron/core). The only dependency is [`cryptography`](https://cryptography.io).

**Run from source** (Python 3.9+):

```bash
pip install -e .
python -m acheron          # or just: acheron-transfer
```

**Run the tests:**

```bash
pip install -e ".[test]"
python -m pytest
```

The tests cover the handshake and encryption, connection codes, a real transfer between two copies of the engine, the crossing controls (pause, turn back, reorder, resume), link drops, the local network list, the local web server and the sharing zip.

**Build the exe:** every push to `main` is tested, built into a single `AcheronTransfer.exe`, started once to check it works, and published on the Releases page automatically ([workflow](.github/workflows/build.yml)). To build on your own PC instead:

```powershell
powershell -File scripts\build.ps1     # → dist\AcheronTransfer.exe and dist\AcheronTransfer-Share.zip
```

### Project layout

```
acheron/
├── core/          transfer engine: encryption, wire protocol, file transfer,
│                  connection codes, UPnP, settings
├── app/
│   ├── server.py  local web server and bridge to the engine
│   ├── packager.py  builds the sharing zip
│   └── ui/        the interface (HTML, CSS, JS, the ferryman, bundled fonts)
└── __main__.py    entry point (python -m acheron, and the exe)
tests/             automated tests (pytest)
scripts/           build.ps1 (local build), smoke_test.ps1 (start-up check)
docs/              settings reference and images
assets/            app icon (compass rose)
AcheronTransfer.spec   PyInstaller recipe for the exe
```

## Credits

Fonts bundled with the app, all under the [SIL Open Font License 1.1](https://openfontlicense.org): Cinzel by Natanael Gama, Spectral by Production Type, Courier Prime by Alan Dague-Greene.

Acheron Transfer was called *AetherLink* in early versions. Some internal names (the settings folder, wire-protocol labels) keep that name on purpose so older copies stay compatible and your settings are kept.

## License

[MIT](LICENSE) © 2026 MR-DIGG. The bundled fonts keep their own license (SIL OFL 1.1, see above).
