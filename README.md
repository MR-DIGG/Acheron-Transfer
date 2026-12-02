# Acheron Transfer

*(formerly AetherLink)*

## Getting the app

Every change to `main` is built automatically on GitHub (see `.github/workflows/build.yml`):
the build makes a single `AcheronTransfer.exe` with the interface and icons bundled inside,
starts it to check it works (`scripts/smoke_test.ps1`), and publishes it on the
[Releases](../../releases/latest) page together with `AcheronTransfer-Share.zip`.


Simple, secure file transfer between two Windows PCs, anywhere in the world. Files travel directly from one computer to the other over an end-to-end encrypted connection — no account, no cloud service, no upload limits.

## Building it yourself (optional)

1. Install Python 3.9+ from https://www.python.org/downloads/ (tick *"Add python.exe to PATH"*).
2. Double-click **`build_all.bat`**. The first run takes a few minutes (it uses wheels in `offline_deps\` if present, otherwise downloads them).
3. When it finishes, the new `dist\` folder contains:
   - **`AcheronTransfer.exe`** — the app. Run this yourself.
   - **`AcheronTransfer-Share.zip`** — send this to the other person. They unzip it anywhere and double-click the exe inside. Same program, no install.

Prefer running from source without building? Double-click **`run_station.bat`** instead.

Windows will complain once about the unsigned exe: click *More info → Run anyway* on the SmartScreen prompt, and **Allow** on the firewall prompt (that one matters — hosting doesn't work if it's blocked).

## Using it

Both people run AetherLink. One hosts, the other joins — it doesn't matter who:

1. One person clicks **Connect → Host → Start Hosting**. A colored banner explains whether the code will work: green means the port opened automatically; yellow means swap roles or forward a port (instructions appear right there); red means your ISP blocks hosting entirely (CGNAT) and the banner explains the workarounds.
2. That person sends their connection code to the other (chat, email — any channel you trust; the code contains the encryption secret).
3. The other person clicks **Connect → Join**, pastes the code, and clicks Connect.
4. Once connected, either side can send from the **Send** tab. Incoming files appear under **Receive** for accept/decline and land in your Downloads folder (changeable in Settings).

## What's in this folder

| File / folder | What it is |
|---|---|
| `build_all.bat` | Builds `dist\AcheronTransfer.exe` and `dist\AcheronTransfer-Share.zip` locally. |
| `AcheronTransfer.spec` | Build recipe shared by `build_all.bat` and the GitHub build. |
| `assets\` | App icon. |
| `scripts\smoke_test.ps1` | Start-up check run on every build. |
| `run_station.bat` | Runs the app straight from source (no exe build). |
| `station\` | The app: a tiny local web server (`main.py`), the interface (`ui\`), and the share-zip builder (`packager.py`). |
| `aetherlink\` | The core library: encryption, wire protocol, file transfer, connection codes, UPnP, settings. |
| `requirements-build.txt` | Exact build tool versions. |
| `requirements.txt` | The one runtime dependency (`cryptography`), for reference. |

## Security, in short

- Every session uses fresh X25519 keys mixed with the secret inside the connection code, deriving ChaCha20-Poly1305 (or AES-256-GCM) keys. A network eavesdropper sees only ciphertext, and past sessions stay unreadable even if a device is compromised later (forward secrecy).
- Both sides must prove they know the connection code before any data flows, which blocks man-in-the-middle attacks.
- Every received file is integrity-checked with a BLAKE2b-256 digest.
- The connection code is the only secret: treat it like a password, and note it stops working when the host stops hosting.
- Honest limits: the host's network must accept inbound connections (UPnP, a forwarded port, or a mesh VPN like Tailscale), and the exe is unsigned, so Windows warns once on first launch.

## Settings reference

Settings persist in `%APPDATA%\AetherLink\settings.json` and are editable in the app.

| Setting | Default | What it does |
|---|---|---|
| `download_dir` | your `Downloads` folder | Where received files are saved. |
| `start_on_boot` | `false` | Launch AetherLink when Windows starts. |
| `notifications` | `true` | Desktop notifications for incoming transfers. |
| `upnp_enabled` | `true` | Ask the router to open the port automatically when hosting. |
| `manual_port` | `47600` | The TCP port to listen on (forward this manually if UPnP fails). |
| `advertise_ip` | *(blank = auto)* | Advanced: the IP embedded in your code — set a Tailscale IP to host through CGNAT. |
| `auto_accept_paired` | `false` | Skip confirmation for known peers. |
| `require_confirmation` | `true` | Ask before accepting incoming files. |
| `cipher` | `chacha20-poly1305` | Session cipher (`chacha20-poly1305` or `aes-256-gcm`). |
| `bandwidth_limit_mbps` | `0` (unlimited) | Cap outbound transfer speed. |
| `verify_integrity` | `true` | Hash-check received files before finalizing. |
| `chunk_size_kb` | `256` | Transfer chunk size. |

See `GUIDE.pdf` for a one-page overview of the files and workflow.
