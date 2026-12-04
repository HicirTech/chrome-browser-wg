/** A userspace WireGuard tunnel: tcpip.js (lwIP compiled to WASM) runs TCP/IP over a tun interface, and the WireGuard
 *  peer carries the tun's packets over a UDP socket (endpoint-socket.ts). Routed connections, and the DNS lookups for
 *  them, both go through it. */

import { lookup } from "node:dns/promises";
import { createStack, type TcpConnection } from "tcpip";

import { describeError, TimeoutError, withTimeout } from "../../shared/timeout";
import { cidrContains, isIpv4, parseIpAddress, type CidrRange } from "../net/ip-address";
import type { WgConfig } from "../wg-config";
import { deriveHandshakeKeys } from "../wireguard/handshake";
import { createPeer, TICK_INTERVAL_MS, type Peer, type PeerEvent, type PeerStats } from "../wireguard/peer";
import { createResolver, DnsLookupError } from "./dns-resolver";
import { openEndpointSocket } from "./endpoint-socket";
import { clampMssInPlace, mssForMtu } from "./mss-clamp";

/** Four initiations: long enough for a slow path, short enough to report a dead server promptly. */
export const HANDSHAKE_WAIT_MS = 20 * 1000;
export const CONNECT_TIMEOUT_MS = 15 * 1000;
/** Addresses nothing behind the tunnel has: 0.0.0.0/8, which DNS filters answer for the names they block, and
 *  loopback. Dialing them would only end after CONNECT_TIMEOUT_MS, holding one of the browser's proxy connections. */
const UNREACHABLE_RANGES: readonly CidrRange[] = [
  { address: Uint8Array.of(0, 0, 0, 0), prefixLength: 8 },
  { address: Uint8Array.of(127, 0, 0, 0), prefixLength: 8 },
];

export type TunnelErrorKind = "endpoint_unresolved" | "handshake_timeout" | "dns_failed" | "address_not_allowed" | "connect_timeout";

export class TunnelError extends Error {
  constructor(
    readonly kind: TunnelErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export interface Tunnel {
  /** Opens a TCP connection through the tunnel; a host name is resolved by the tunnel's DNS server. */
  readonly connect: (host: string, port: number) => Promise<TcpConnection>;
  readonly stats: () => PeerStats;
  readonly close: () => void;
}

export interface TunnelOptions {
  readonly onPeerEvent: (event: PeerEvent) => void;
  readonly log: (message: string) => void;
}

interface Endpoint {
  readonly address: string;
  readonly port: number;
  readonly family: 4 | 6;
}

const resolveEndpoint = async ({ host, port }: WgConfig["endpoint"]): Promise<Endpoint> => {
  const literal = parseIpAddress(host);

  if (literal !== null) {
    return { address: host, port, family: isIpv4(literal) ? 4 : 6 };
  }

  try {
    const { address, family } = await lookup(host);
    return { address, port, family: family === 6 ? 6 : 4 };
  } catch (cause) {
    throw new TunnelError("endpoint_unresolved", `cannot resolve ${host}: ${describeError(cause)}`);
  }
};

const waitForFirstHandshake = async (completed: Promise<void>, config: WgConfig): Promise<void> => {
  try {
    await withTimeout(completed, HANDSHAKE_WAIT_MS, "handshake");
  } catch (cause) {
    const where = `${config.endpoint.host}:${config.endpoint.port}`;
    const reason = cause instanceof TimeoutError ? `no answer within ${HANDSHAKE_WAIT_MS / 1000} s` : describeError(cause);
    throw new TunnelError("handshake_timeout", `handshake with ${where} failed: ${reason}`);
  }
};

/** Ends at the first packet after the tunnel closed. */
const pumpOutbound = async (reader: ReadableStreamDefaultReader<Uint8Array>, peer: Peer, mss: number, isClosed: () => boolean): Promise<void> => {
  for (;;) {
    const { value, done } = await reader.read();

    if (done || isClosed()) {
      return;
    }

    clampMssInPlace(value, mss);
    peer.send(value);
  }
};

export const openTunnel = async (config: WgConfig, options: TunnelOptions): Promise<Tunnel> => {
  const endpoint = await resolveEndpoint(config.endpoint);
  const tunAddress = config.addresses.find((range) => isIpv4(range.address));

  if (tunAddress === undefined) {
    throw new TunnelError("address_not_allowed", "the config has no IPv4 Address");
  }

  const [a = 0, b = 0, c = 0, d = 0] = tunAddress.address;
  const stack = await createStack();
  // A /0 mask makes every destination on-link, so the tun interface is the stack's only route.
  const tun = await stack.interfaces.createTun({ ip: `${a}.${b}.${c}.${d}/0` });
  const tunWriter = tun.writable.getWriter();
  const tunReader = tun.readable.getReader();
  const mss = mssForMtu(config.mtu);
  const firstHandshake = Promise.withResolvers<void>();

  const peer = createPeer({
    keys: deriveHandshakeKeys(config.privateKey, config.peerPublicKey, config.presharedKey),
    mtu: config.mtu,
    persistentKeepaliveMs: config.persistentKeepaliveSeconds === null ? null : config.persistentKeepaliveSeconds * 1000,
    allowedIps: config.allowedIps,
    transmit: (datagram) => {
      socket.send(datagram, endpoint.port, endpoint.address);
    },
    deliver: (packet) => {
      clampMssInPlace(packet, mss);
      tunWriter.write(packet).catch((cause: unknown) => options.log(`tunnel: tun write failed: ${describeError(cause)}`));
    },
    onEvent: (event) => {
      if (event.type === "handshakeCompleted") {
        firstHandshake.resolve();
      } else {
        firstHandshake.reject(new Error("the peer gave up"));
      }

      options.onPeerEvent(event);
    },
    now: () => performance.now(),
    wallClock: () => Date.now(),
    random: Math.random,
    randomIndex: () => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0,
  });

  const socket = await openEndpointSocket(endpoint.family, {
    onDatagram: (datagram) => {
      try {
        peer.receive(datagram);
      } catch (cause) {
        options.log(`tunnel: dropped a handshake response: ${describeError(cause)}`);
      }
    },
    onError: (cause) => options.log(`tunnel: udp socket error: ${describeError(cause)}`),
  });

  const ticker = setInterval(peer.tick, TICK_INTERVAL_MS);
  let closed = false;

  const close = (): void => {
    closed = true;
    clearInterval(ticker);
    peer.close();
    socket.close();
    // The tun's readable stays open: connections the proxy closes afterwards still make lwIP send a FIN or RST, which
    // tcpip.js enqueues asynchronously, and enqueueing into a cancelled stream throws where nothing can catch it.
    stack.close();
  };

  pumpOutbound(tunReader, peer, mss, () => closed).catch((cause: unknown) => options.log(`tunnel: outbound pump stopped: ${describeError(cause)}`));
  peer.connect();

  try {
    await waitForFirstHandshake(firstHandshake.promise, config);
  } catch (cause) {
    close();
    throw cause;
  }

  const resolve = createResolver(stack.udp, config.dnsServers);

  const resolveName = async (name: string): Promise<string> => {
    try {
      return await resolve(name);
    } catch (cause) {
      throw cause instanceof DnsLookupError ? new TunnelError("dns_failed", cause.message) : cause;
    }
  };

  const connect = async (host: string, port: number): Promise<TcpConnection> => {
    const address = parseIpAddress(host) === null ? await resolveName(host) : host;
    const bytes = parseIpAddress(address);

    if (bytes === null || !isIpv4(bytes)) {
      throw new TunnelError("address_not_allowed", `${host} has no IPv4 address; the tunnel stack is IPv4-only`);
    }

    if (UNREACHABLE_RANGES.some((range) => cidrContains(range, bytes))) {
      const named = address === host ? address : `${host} resolves to ${address}, which`;
      throw new TunnelError("address_not_allowed", `${named} cannot be reached through the tunnel`);
    }

    if (!config.allowedIps.some((range) => cidrContains(range, bytes))) {
      throw new TunnelError("address_not_allowed", `${address} is outside the peer's AllowedIPs`);
    }

    try {
      return await withTimeout(stack.tcp.connect({ host: address, port }), CONNECT_TIMEOUT_MS, `connection to ${address}:${port}`, (late) => {
        late.close().catch(() => undefined);
      });
    } catch (cause) {
      throw cause instanceof TimeoutError ? new TunnelError("connect_timeout", cause.message) : cause;
    }
  };

  return { connect, stats: peer.stats, close };
};
