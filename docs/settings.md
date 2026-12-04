# Settings reference

Everything here can be changed in the app's **Settings** tab. Settings are saved in
`%APPDATA%\AetherLink\settings.json` (the folder keeps the app's earlier name so existing settings carry over).

| Setting | Default | What it does |
|---|---|---|
| `download_dir` | your `Downloads` folder | Where received files are saved. |
| `start_on_boot` | `false` | Start Acheron Transfer when Windows starts. |
| `notifications` | `true` | Desktop notifications for incoming transfers. |
| `upnp_enabled` | `true` | Ask the router to open the port automatically when hosting. |
| `lan_visible` | `true` | Show this computer's name to others on the same local network, so they can ask to connect without a code (you always accept or decline). Turn off on public Wi-Fi. |
| `manual_port` | `47600` | The TCP port to listen on (forward this one by hand if UPnP fails). |
| `advertise_ip` | *(blank = automatic)* | Advanced: the address put in your code. Set a Tailscale IP (`100.x.x.x`) to host from behind CGNAT. |
| `auto_accept_paired` | `false` | Skip the accept/decline question for known peers. |
| `require_confirmation` | `true` | Ask before accepting incoming files. |
| `cipher` | `chacha20-poly1305` | Session cipher: `chacha20-poly1305` or `aes-256-gcm`. |
| `bandwidth_limit_mbps` | `0` (unlimited) | Cap the outgoing transfer speed. |
| `verify_integrity` | `true` | Check each received file's digest before keeping it. |
| `chunk_size_kb` | `256` | Size of each encrypted chunk on the wire. |

## When the connection won't go through

Only the **host** needs to be reachable from the internet. The app tells you on screen whether that worked:

- **Green:** the port was opened automatically. Send the code.
- **Yellow:** the router didn't open the port. Easiest fix: swap roles and let the other person host. Or forward the port shown on screen in your router.
- **Red:** your internet provider shares one public address between many customers (CGNAT), so nobody can reach you directly. Let the other person host, or both install [Tailscale](https://tailscale.com) and put your Tailscale IP in `advertise_ip`.
