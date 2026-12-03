# WG Split

Routes chosen sites, or the whole browser, through a WireGuard tunnel while everything else keeps using the
machine's own network. A Chrome/Edge extension decides what goes through the tunnel; a local companion,
`wg-split-host.exe`, runs the tunnel in user space and offers it to the browser as a local proxy. No WireGuard
installation, virtual network adapter or administrator rights are needed.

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
  implements the WireGuard client side (Noise_IKpsk2 handshake, transport, timers) in TypeScript over a Bun UDP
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

## Build

1. `bun install --frozen-lockfile`
2. `bun run build`

The build writes `dist/extension` (load it unpacked) and `dist/host/wg-split-host.exe`. Step 1 also copies the patched
tcpip build into `node_modules` (see Development); with `--ignore-scripts` the tests run against tcpip's published one.

On an SMB share such as `W:`, Bun cannot replace `bun.lock` in place. To change dependencies there, run
`bun install --lockfile-only` in a copy of `package.json` on a local disk, copy the new `bun.lock` back, then run
step 1.

## Install on a machine

1. Copy `dist` to a local folder, for example `%LOCALAPPDATA%\Programs\wg-split`. Do not use a network drive: the
   browser starts the host and loads the extension from this folder, also when you are away from home.
2. In that folder run `host\wg-split-host.exe register`. It writes the host manifest under
   `%LOCALAPPDATA%\wg-split` and one registry value per browser under `HKCU`; no elevation is needed.
3. Open `chrome://extensions` or `edge://extensions`, turn on developer mode, choose **Load unpacked**, and pick the
   `extension` folder. The extension ID is fixed at `ckagfcoapmogddbnmlkjjjanmfmmnhcb`, the only ID the host accepts.
4. Open the extension's settings page and import the `.conf` file.

To undo the registration, run `wg-split-host.exe unregister`.

## Host commands

| Command | What it does |
|---|---|
| `register` | Lets Chrome and Edge start this executable (current user). |
| `unregister` | Removes that registration. |
| `import <file>` | Stores a config, DPAPI-protected, as the settings page does. |
| `check [--config <file>] [--http <url>]` | Opens the tunnel, then GETs a plain-HTTP URL through it (default `http://example.com/`). Uses the stored config unless `--config` is given. |
| `help` | Shows the usage text. |

Each command prints one JSON object. Exit codes: `0` success, `2` check failed, `3` config missing or invalid,
`4` server unreachable, `64` usage error.

## Data and security

| Item | Where | Notes |
|---|---|---|
| Imported config | `%LOCALAPPDATA%\wg-split\profile.dat` | DPAPI, bound to the current Windows user and to an application-specific entropy value. |
| Host manifest | `%LOCALAPPDATA%\wg-split\wg_split_host.json` | Names the executable and the allowed extension ID. |
| Log | `%LOCALAPPDATA%\wg-split\host.log` | Truncated past 1 MB. Never contains keys or config text. |
| Proxy | `127.0.0.1`, random port | Answers nothing without the random credentials of the current run, which only the extension knows. |
| Routing state | Extension session storage | Cleared when the browser exits. |

## Limitations

- The tunnel stack is IPv4 only. Sites with no IPv4 address cannot be routed.
- WebRTC does not use the proxy, so a page can still learn the real address that way.
- From mainland China, plain WireGuard is often interfered with; nothing here disguises it.
- `wg-split-host.exe` is large (about 86 MB) because the Bun runtime is compiled in.
- tcpip.js's JavaScript, used as published, never frees its copy of the data a connection sends, and a stack cannot
  be shut down. The host's memory therefore grows with the traffic sent through the tunnel and with each reconnect
  within one run; the host exits, and frees all of it, whenever no site needs the tunnel.
- Names are resolved over UDP only. A truncated DNS reply, rare for IPv4 addresses, fails the lookup.
- Tested against one real server so far, a wg-easy server: the handshake, DNS inside the tunnel, plain HTTP, and HTTPS
  through the proxy, including a 5 MB download.

## Development

- `bun test` runs every test. `bun run typecheck` runs the TypeScript checker. `bun run dev` rebuilds on change.
- Crypto tests compare against independent implementations: OpenSSL (through Node), Python's `hashlib`, and the
  RFC 7748 vectors.
- `tests/fakes/wireguard-server.ts` is a WireGuard server on a real localhost UDP socket in front of a second
  tcpip.js stack. `tests/host/tunnel-proxy.test.ts` runs proxy → tunnel → server → DNS, echo and HTTP services end
  to end.
- `vendor/tcpip/tcpip.wasm` replaces the WebAssembly half of tcpip.js 0.4.1, the version `package.json` pins. It is
  built from tcpip.js's 0.4.1 release commit and lwIP 2.2.0 with `vendor/tcpip/tcpip-0.4.1.patch`, which:
  - hands every pbuf of a chain to JavaScript, so segments that arrive out of order no longer lose stream data;
  - copies each tun packet into a pbuf lwIP owns and frees the binding's buffer, which leaked;
  - sends chained packets, and delivers reassembled UDP datagrams, in one piece;
  - raises the TCP receive window from 5,840 bytes to 512 KiB, with window scaling.

  `tests/host/tcpip-stack.test.ts` covers each change, and every case fails with the published build.
- To rebuild it, extract WASI SDK 34 (`wasi-sdk-34.0-x86_64-windows.tar.gz` from
  [WebAssembly/wasi-sdk](https://github.com/WebAssembly/wasi-sdk/releases)) and run
  `bun scripts/build-tcpip-wasm.ts --wasi-sdk <folder>`. It clones both source trees, applies the patch and compiles
  the way tcpip.js's Makefile does, without make; the output is the same byte for byte.
- `bun install` runs `scripts/install-patched-tcpip.ts`, which copies the build into `node_modules/tcpip` for tests
  and `bun run`. `scripts/embed-tcpip-wasm.ts` embeds it in the compiled host directly, and explains why tcpip.js
  needs help finding its WASM there.
