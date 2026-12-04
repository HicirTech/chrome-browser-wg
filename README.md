# WG Split

Routes chosen sites, or the whole browser, through a WireGuard tunnel while everything else keeps using the
machine's own network. A Chrome/Edge extension decides what goes through the tunnel; a local companion,
`wg-split-host.exe`, runs the tunnel in user space and offers it to the browser as a local proxy. No WireGuard
installation or virtual network adapter is needed. Installing a release asks for administrator rights once, for the
browser policies that let the extension run without developer mode.

## How it works

```
routed tab ─► Chrome PAC script ─► 127.0.0.1:<random port>  HTTP proxy, per-run credentials
                                        │
                                        ▼
                         tcpip.js (lwIP in WASM) ─► WireGuard client (TypeScript) ─► UDP ─► server
```

- **Extension** (`src/extension`, Manifest V3, React + MUI). Holds the routing state, writes Chrome's proxy
  setting as a PAC script, answers the proxy's credential challenge, and shows a toolbar badge.
- **Host** (`src/host`, Bun, compiled to one executable). Chrome or Edge starts it through native messaging. It
  implements the WireGuard client side (Noise_IKpsk2 handshake, transport, timers) in TypeScript over a UDP
  socket, runs TCP/IP with tcpip.js, resolves names with the config's DNS servers inside the tunnel, and keeps the
  imported config encrypted with Windows DPAPI.
- **Contract** between the two: `src/shared/host-protocol.ts`.

### What a switch does

- A switch routes the **registrable domain** of the current page and all its subdomains (`www.example.co.uk` →
  `example.co.uk`).
- A routed site stays routed until its switch is turned off, every tab that showed it while routed has closed, or
  the browser exits.
- Chrome and Edge can only choose a proxy per host, not per tab. Other tabs that open a routed site therefore use
  the tunnel as well; their badge says `VPN`.
- Other sites a page loads (CDNs, APIs) go direct unless switched on too. The popup lists them.
- **Global mode** routes every site until it is switched off or the browser exits.
- Routed sites **fail closed**: while the tunnel is starting, or after it is lost, they fail rather than go direct.
  Loopback addresses never go through the tunnel.

## Prerequisites

- Windows 10 or 11, Chrome or Edge 116 or newer.
- [Bun](https://bun.sh) 1.4 to build.
- A WireGuard config in wg-quick format, as wg-easy exports it, with exactly one `[Peer]` that has an `Endpoint`,
  an IPv4 `Address`, and an IPv4 `DNS` server. Use a client of its own: two devices sharing one key keep taking the
  session from each other.

## Install from a release

1. From the repository's Releases page, download `wg-split-<version>-windows-x64.zip` and extract all of it to a
   local folder.
2. Double-click `install.cmd` and accept the UAC prompt. It installs for every user of the PC:
   - copies the host and the packed extension, `wg-split.crx`, to `C:\Program Files\WG Split`;
   - registers the host with Chrome and Edge under `HKLM`;
   - adds the extension's ID to the `ExtensionInstallAllowlist` policy and that folder to `ExtensionInstallSources`,
     for both browsers, after any entries other programs put there;
   - lists WG Split in Windows' installed apps;
   - opens `wg-split.crx` in Edge and Chrome, whichever are installed. A browser that is already running keeps the
     policies it read at start until it restarts, its policies are reloaded, or 15 minutes pass; so install first
     asks you to open `edge://policy` or `chrome://policy` in it, click **Reload policies**, and press Enter.
3. In each browser window that opened, choose **Add extension**. Developer mode stays off. Because of the two
   policies, the browser says it is managed by your organization. If the browser refuses the extension, reload its
   policies as above and open `C:\Program Files\WG Split\wg-split.crx` in it again.
4. Open the extension's settings page and import the `.conf` file.

Windows SmartScreen may warn about `wg-split-host.exe`, which is not code-signed: choose **More info**, then **Run
anyway**. A per-user registration from `register` (see below) would hide the one for every user, so install removes it.
A copy loaded unpacked before version 0.1.0 had another extension ID, which the host no longer accepts: remove it.

To uninstall, choose WG Split in Settings → Apps → Installed apps, or double-click `uninstall.cmd` in the release
folder. It deletes the folder, the registration and its own policy entries; other programs' entries stay. Then remove
WG Split in `edge://extensions` or `chrome://extensions`: without the policy the browser switches it off. The imported
config stays in `%LOCALAPPDATA%\wg-split` until you delete that folder.

## Build

1. `bun install --frozen-lockfile`
2. `bun run build`

The build writes `dist/extension` (load it unpacked) and `dist/host/wg-split-host.exe`. Step 1 also patches tcpip's
JavaScript and copies the patched `tcpip.wasm` into `node_modules` (see Development); with `--ignore-scripts` the tests
run against tcpip's published WebAssembly.

On an SMB share such as `W:`, Bun cannot replace `bun.lock` in place. To change dependencies there, run
`bun install --lockfile-only` in a copy of `package.json` on a local disk, copy the new `bun.lock` back, then run
step 1.

## Install a development build

This needs developer mode, but no administrator rights.

1. Copy `dist` to a local folder, for example `%LOCALAPPDATA%\Programs\wg-split`. Do not use a network drive: the
   browser starts the host and loads the extension from this folder, also when you are away from home.
2. In that folder run `host\wg-split-host.exe register`. It writes the host manifest under
   `%LOCALAPPDATA%\wg-split` and one registry value per browser under `HKCU`; no elevation is needed.
   Run it from a terminal you opened yourself. Started inside a packaged (MSIX) app, such as a terminal or a coding
   agent in the Claude desktop app, it reports success, but Windows keeps the registry values and the new
   `%LOCALAPPDATA%\wg-split` folder in that app's private store. Only programs started from that app then find the
   host; the browser answers "Specified native messaging host not found." Running `register` again from an
   ordinary terminal fixes it.
3. Open `chrome://extensions` or `edge://extensions`, turn on developer mode, choose **Load unpacked**, and pick the
   `extension` folder. The extension ID is fixed at `gplmmlaiobojbkocfkgdjabogemnidac`, the only ID the host accepts.
4. Open the extension's settings page and import the `.conf` file.

To undo the registration, run `wg-split-host.exe unregister`.

## Host commands

| Command | What it does |
|---|---|
| `install` | Installs for every user from the release folder it runs in, after a UAC prompt (see Install from a release). |
| `uninstall` | Undoes `install`. |
| `register` | Lets Chrome and Edge start this executable (current user). |
| `unregister` | Removes that registration. |
| `import <file>` | Stores a config, DPAPI-protected, as the settings page does. |
| `check [--config <file>] [--http <url>]` | Opens the tunnel, then GETs a plain-HTTP URL through it (default `http://example.com/`). Uses the stored config unless `--config` is given. |
| `help` | Shows the usage text. |

Each command prints one JSON object. Exit codes: `0` success, `2` check failed, `3` config missing or invalid,
`4` server unreachable, `64` usage error. With `--pause`, a command waits for Enter before it exits; `install.cmd`,
`uninstall.cmd` and the installed-apps entry use it so their window stays open.

## Data and security

| Item | Where | Notes |
|---|---|---|
| Imported config | `%LOCALAPPDATA%\wg-split\profile.dat` | DPAPI, bound to the current Windows user and to an application-specific entropy value. |
| Host manifest | `%LOCALAPPDATA%\wg-split\wg_split_host.json` | Names the executable and the allowed extension ID. After `install`: `C:\Program Files\WG Split\wg_split_host.json`. |
| Browser policies | `HKLM\SOFTWARE\Policies\Microsoft\Edge` and `...\Google\Chrome`, lists `ExtensionInstallAllowlist` and `ExtensionInstallSources` | Written by `install`: the extension ID, and `file:///C:/Program%20Files/WG%20Split/*`. Uninstall removes only these entries. |
| Log | `%LOCALAPPDATA%\wg-split\host.log` | Truncated past 1 MB. Never contains keys or config text. |
| Proxy | `127.0.0.1`, random port | Answers nothing without the random credentials of the current run, which only the extension knows. Right after the tunnel opens, the extension sends one request for `wg-split.invalid` through it, so the browser caches the credentials before its own requests need them; the proxy answers that request itself. |
| Routing state | Extension session storage | Cleared when the browser exits. |

## Limitations

- The tunnel stack is IPv4 only. Sites with no IPv4 address cannot be routed.
- WireGuard's encryption and the TCP/IP stack run in the host's one JavaScript thread, so one CPU core bounds the
  tunnel: on a Ryzen 7 9800X3D a download reaches about 400 Mbit/s.
- One upload connection reaches about 130 Mbit/s at a 10 ms round trip. lwIP keeps at most 128 KiB unacknowledged:
  with 512 KiB it sent bursts that lost packets, and its Reno recovery, which ignores SACKs, then stalled for seconds.
- A name the tunnel's DNS server answers with `0.0.0.0` or a loopback address, as ad-blocking DNS servers do for the
  names they block, fails at once with a 403 instead of waiting out the 15-second connect timeout.
- WebRTC does not use the proxy, so a page can still learn the real address that way.
- From mainland China, plain WireGuard is often interfered with; nothing here disguises it.
- `wg-split-host.exe` is large (about 86 MB) because the Bun runtime is compiled in.
- Names are resolved over UDP only. A truncated DNS reply, rare for IPv4 addresses, fails the lookup.
- Tested against one real server so far, a wg-easy server: the handshake, DNS inside the tunnel, plain HTTP, and HTTPS
  through the proxy, including 50 MB downloads and uploads.

## Development

- `bun test` runs every test. `bun run typecheck` runs the TypeScript checker. `bun run dev` rebuilds on change.
- Crypto tests compare against independent implementations: OpenSSL (through Node), Python's `hashlib`, the RFC 7748
  and RFC 8439 vectors, and @noble/ciphers.
- `tests/fakes/wireguard-server.ts` is a WireGuard server on a real localhost UDP socket in front of a second
  tcpip.js stack. `tests/host/tunnel-proxy.test.ts` runs proxy → tunnel → server → DNS, echo and HTTP services end
  to end.
- `vendor/tcpip/tcpip.wasm` replaces the WebAssembly half of tcpip.js 0.4.1, the version `package.json` pins. It is
  built from tcpip.js's 0.4.1 release commit and lwIP 2.2.0 with `vendor/tcpip/tcpip-0.4.1.patch`, which:
  - hands every pbuf of a chain to JavaScript, so segments that arrive out of order no longer lose stream data;
  - copies each tun packet into a pbuf lwIP owns and frees the binding's buffer, which leaked;
  - sends chained packets, and delivers reassembled UDP datagrams, in one piece;
  - raises the TCP receive window from 5,840 bytes to 512 KiB, with window scaling, the send buffer to 128 KiB, and
    the TCP segments all connections share from 16 to 4,096;
  - acknowledges data that arrives out of order selectively (SACK). Without it a sender learns of one lost segment per
    round trip, and with the few percent a WireGuard path can lose at full speed, downloads slowed to a fraction;
  - reports a connection lwIP resets or aborts to JavaScript (`failed_tcp_connection`); before, nothing did;
  - stops reporting on a connection once JavaScript has closed it, or once lwIP finishes a close our side began, since
    lwIP then frees the pcb on its own and reuses it for a newer connection;
  - has `send_tcp_chunk` return lwIP's `ERR_MEM` when lwIP is out of the segments all connections share and nothing of
    the connection is in flight; its 0 made the send wait forever for an acknowledgement. Bytes lwIP queued count as
    sent even if sending them right away fails, so they are never queued twice.
- To rebuild `tcpip.wasm`, extract WASI SDK 34 (`wasi-sdk-34.0-x86_64-windows.tar.gz` from
  [WebAssembly/wasi-sdk](https://github.com/WebAssembly/wasi-sdk/releases)) and run
  `bun scripts/build-tcpip-wasm.ts --wasi-sdk <folder>`. It clones both source trees, applies the patch and compiles
  the way tcpip.js's Makefile does, without make; the output is the same byte for byte.
- `bun install` runs `scripts/install-patched-tcpip.ts`, which copies `tcpip.wasm` into `node_modules/tcpip` for tests
  and `bun run`. `scripts/embed-tcpip-wasm.ts` embeds it in the compiled host directly, and explains why tcpip.js
  needs help finding its WASM there.
- `patches/tcpip@0.4.1.patch`, which bun applies on install (`patchedDependencies`), changes tcpip's JavaScript:
  - a TCP send frees its copy of the data once every byte is queued, which it never did;
  - a stack gets `close()`, which stops the timer that otherwise keeps it alive; the tunnel calls it when it closes;
  - a connection reported as reset or aborted fails its pending connect, read and write and stays away from
    WebAssembly from then on. Before, it waited forever, and closing it handed lwIP a pcb lwIP had already freed;
  - a connection lets go of its pcb when it closes, so a second close does nothing. Before, closing a connection that
    had unread data twice freed its pcb twice: every newer connection then got that same pcb, and lwIP looped forever;
  - a close lwIP completes after our side shut down writing ends the readable after the data already received,
    instead of failing it and dropping that data;
  - a connection attempt fails at once when lwIP has no free pcb, instead of waiting forever;
  - a send that finds lwIP out of segments offers its data again 10 ms later, where it used to wait forever.

  `scripts/patch-tcpip-js.ts` makes exactly these changes, and its header explains how to regenerate the patch.
- `tests/host/tcpip-stack.test.ts` covers each change to tcpip.js, and every case fails with the published package.
- `src/host/wireguard/chacha20poly1305.wasm` is the ChaCha20-Poly1305 every WireGuard packet goes through, compiled
  from `chacha20poly1305.c` next to it; @noble/ciphers' JavaScript, which it replaced, took 40% of the host's CPU time
  in a download. To rebuild it, run `bun scripts/build-chacha20poly1305-wasm.ts --wasi-sdk <folder>` with the same
  WASI SDK; it rebuilds the checked-in file byte for byte.

## Release

- `bun run package --key <file>` builds, then writes `release/wg-split-<version>/` (the host, `wg-split.crx`,
  `install.cmd`, `uninstall.cmd`), the same files as `release/wg-split-<version>-windows-x64.zip`, and that zip's
  SHA-256. `scripts/crx.ts` signs the CRX3 package and `scripts/zip.ts` writes both zips, byte for byte the same for
  the same input.
- The key is the RSA private key, in PEM, whose public half is `key` in `src/extension/manifest.json`: the browser
  derives the extension ID from the key that signed the CRX, and the package script refuses any other key. It is kept
  outside the repository and in the repository's `EXTENSION_KEY` secret. Losing it means a new key, so a new extension
  ID: update `key`, `EXTENSION_ID`, and reinstall everywhere.
- Pushing a tag `v<version>` equal to `package.json`'s version runs `.github/workflows/release.yml` on Windows: type
  check, tests, build, package with `EXTENSION_KEY`, then a GitHub release with the zip and its `.sha256`.
