import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect as connectTcp, type Socket } from "node:net";

import { parseCidr, parseIpAddress } from "../../src/host/net/ip-address";
import { startProxyServer, type ProxyServer } from "../../src/host/proxy/http-proxy";
import { basicAuthorization } from "../../src/host/proxy/request-head";
import { openTunnel, TunnelError, type Tunnel } from "../../src/host/tunnel/tunnel";
import type { WgConfig } from "../../src/host/wg-config";
import { generatePrivateKey } from "../../src/host/wireguard/crypto";
import { PROXY_PRIMING_HOST, PROXY_PRIMING_STATUS } from "../../src/shared/host-protocol";
import { BLOCKED_HOST, ECHO_HOST, ECHO_PORT, HTTP_BODY, startFakeWireGuardServer, type FakeWireGuardServer } from "../fakes/wireguard-server";

const TEST_TIMEOUT_MS = 30 * 1000;
const AUTHORIZATION = basicAuthorization("wg-split", "test-password");
const CONNECTED_HEAD = "HTTP/1.1 200 Connection Established\r\n\r\n";
/** Far more than the socket buffers between the proxy and its client hold, so the proxy's writes have to wait. */
const RELAYED_BYTES = 4 * 1024 * 1024;
const CLIENT_PAUSE_MS = 300;

const clientConfig = (server: FakeWireGuardServer, overrides: Partial<WgConfig> = {}): WgConfig => ({
  privateKey: generatePrivateKey(),
  addresses: [parseCidr("10.8.0.5/24")!],
  dnsServers: [parseIpAddress("10.8.0.1")!],
  mtu: 1420,
  peerPublicKey: server.publicKey,
  presharedKey: null,
  endpoint: { host: "127.0.0.1", port: server.port },
  allowedIps: [parseCidr("0.0.0.0/0")!],
  persistentKeepaliveSeconds: null,
  ...overrides,
});

const readUntil = (socket: Socket, isComplete: (text: string) => boolean): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");

      if (isComplete(text)) {
        resolve(text);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(text));
  });

const openProxyConnection = async (proxy: ProxyServer): Promise<Socket> => {
  const socket = connectTcp(proxy.port, "127.0.0.1");
  await new Promise((resolve) => socket.once("connect", resolve));
  return socket;
};

describe("tunnel and proxy over a local WireGuard server", () => {
  let server: FakeWireGuardServer;
  let tunnel: Tunnel;
  let proxy: ProxyServer;

  beforeAll(async () => {
    server = await startFakeWireGuardServer();
    tunnel = await openTunnel(clientConfig(server), { onPeerEvent: () => undefined, log: () => undefined });
    proxy = await startProxyServer(tunnel.connect, AUTHORIZATION, () => undefined);
  });

  afterAll(() => {
    proxy.close();
    tunnel.close();
    server.close();
  });

  test("resolves a name with the tunnel's DNS and echoes bytes over TCP", async () => {
    const connection = await tunnel.connect(ECHO_HOST, ECHO_PORT);
    const writer = connection.writable.getWriter();
    const reader = connection.readable.getReader();

    await writer.write(new TextEncoder().encode("ping"));
    const { value } = await reader.read();
    await connection.close();

    expect(new TextDecoder().decode(value)).toBe("ping");
    expect(tunnel.stats().lastHandshakeAt).not.toBeNull();
  }, TEST_TIMEOUT_MS);

  test("tunnels a CONNECT request with the right credentials", async () => {
    const socket = await openProxyConnection(proxy);
    const reply = readUntil(socket, (text) => text.endsWith("ping"));

    socket.write(`CONNECT ${ECHO_HOST}:${ECHO_PORT} HTTP/1.1\r\nHost: ${ECHO_HOST}:${ECHO_PORT}\r\nProxy-Authorization: ${AUTHORIZATION}\r\n\r\n`);
    socket.write("ping");
    const text = await reply;
    socket.destroy();

    expect(text).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
  }, TEST_TIMEOUT_MS);

  test("relays 4 MiB each way intact while its client stops reading for a while", async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on("warning", onWarning);
    const socket = await openProxyConnection(proxy);
    const sent = Uint8Array.from({ length: RELAYED_BYTES }, (_, index) => index % 251);
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    const allReceived = Promise.withResolvers<void>();
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      receivedBytes += chunk.byteLength;

      if (receivedBytes >= CONNECTED_HEAD.length + RELAYED_BYTES) {
        allReceived.resolve();
      }
    });

    // The echo service sends everything back; with the client paused, the proxy's writes to it back up.
    socket.pause();
    socket.write(`CONNECT ${ECHO_HOST}:${ECHO_PORT} HTTP/1.1\r\nHost: ${ECHO_HOST}:${ECHO_PORT}\r\nProxy-Authorization: ${AUTHORIZATION}\r\n\r\n`);
    socket.write(sent);
    await Bun.sleep(CLIENT_PAUSE_MS);
    socket.resume();
    await allReceived.promise;
    socket.destroy();
    process.off("warning", onWarning);
    const received = Buffer.concat(chunks);

    expect(received.subarray(0, CONNECTED_HEAD.length).toString("latin1")).toBe(CONNECTED_HEAD);
    expect(Buffer.compare(received.subarray(CONNECTED_HEAD.length), sent)).toBe(0);
    // Each wait for 'drain' used to leave listeners on the socket until it closed.
    expect(warnings).not.toContain("MaxListenersExceededWarning");
  }, TEST_TIMEOUT_MS);

  test("forwards a plain HTTP request in absolute form", async () => {
    const socket = await openProxyConnection(proxy);
    const reply = readUntil(socket, (text) => text.endsWith(HTTP_BODY));

    socket.write(`GET http://${ECHO_HOST}/ HTTP/1.1\r\nHost: ${ECHO_HOST}\r\nProxy-Authorization: ${AUTHORIZATION}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    const text = await reply;
    socket.destroy();

    expect(text.startsWith("HTTP/1.1 200 OK")).toBe(true);
    expect(text.endsWith(HTTP_BODY)).toBe(true);
  }, TEST_TIMEOUT_MS);

  test("asks for credentials and serves nothing without them", async () => {
    const socket = await openProxyConnection(proxy);
    const reply = readUntil(socket, () => false);

    socket.write(`CONNECT ${ECHO_HOST}:${ECHO_PORT} HTTP/1.1\r\nHost: ${ECHO_HOST}:${ECHO_PORT}\r\n\r\n`);
    const text = await reply;

    expect(text.startsWith("HTTP/1.1 407 Proxy Authentication Required")).toBe(true);
    expect(text).toContain('Proxy-Authenticate: Basic realm="wg-split"');
  }, TEST_TIMEOUT_MS);

  test("reports a name the tunnel's DNS does not know, and the proxy answers 502", async () => {
    const failure = await tunnel.connect("missing.test", ECHO_PORT).catch((cause: unknown) => cause);
    const socket = await openProxyConnection(proxy);
    const reply = readUntil(socket, () => false);
    socket.write(`CONNECT missing.test:443 HTTP/1.1\r\nHost: missing.test:443\r\nProxy-Authorization: ${AUTHORIZATION}\r\n\r\n`);

    expect(failure).toBeInstanceOf(TunnelError);
    expect((failure as TunnelError).kind).toBe("dns_failed");
    expect((failure as TunnelError).message).toBe("missing.test does not exist");
    expect((await reply).startsWith("HTTP/1.1 502 Bad Gateway")).toBe(true);
  }, TEST_TIMEOUT_MS);

  test("refuses at once a name the tunnel's DNS blocks with 0.0.0.0, and the proxy answers 403", async () => {
    const refusal = await tunnel.connect(BLOCKED_HOST, ECHO_PORT).catch((cause: unknown) => cause);
    const socket = await openProxyConnection(proxy);
    const reply = readUntil(socket, () => false);
    socket.write(`CONNECT ${BLOCKED_HOST}:443 HTTP/1.1\r\nHost: ${BLOCKED_HOST}:443\r\nProxy-Authorization: ${AUTHORIZATION}\r\n\r\n`);

    expect(refusal).toBeInstanceOf(TunnelError);
    expect((refusal as TunnelError).kind).toBe("address_not_allowed");
    expect((refusal as TunnelError).message).toBe(`${BLOCKED_HOST} resolves to 0.0.0.0, which cannot be reached through the tunnel`);
    expect((await reply).startsWith("HTTP/1.1 403 Forbidden")).toBe(true);
  }, TEST_TIMEOUT_MS);
});

describe("the extension's priming request", () => {
  test("is challenged like any request, then answered by the proxy itself without dialing", async () => {
    const dialed: string[] = [];
    const proxy = await startProxyServer(
      (host) => {
        dialed.push(host);
        return Promise.reject(new Error("the priming request must not be dialed"));
      },
      AUTHORIZATION,
      () => undefined,
    );

    const send = async (extraHeaders: string): Promise<string> => {
      const socket = await openProxyConnection(proxy);
      const reply = readUntil(socket, () => false);
      socket.write(`GET http://${PROXY_PRIMING_HOST}/ HTTP/1.1\r\nHost: ${PROXY_PRIMING_HOST}\r\n${extraHeaders}\r\n`);
      return reply;
    };

    try {
      const challenge = await send("");
      const answer = await send(`Proxy-Authorization: ${AUTHORIZATION}\r\n`);

      expect(challenge.startsWith("HTTP/1.1 407 Proxy Authentication Required")).toBe(true);
      expect(answer).toBe(`HTTP/1.1 ${PROXY_PRIMING_STATUS} No Content\r\nConnection: close\r\n\r\n`);
      expect(dialed).toEqual([]);
    } finally {
      proxy.close();
    }
  }, TEST_TIMEOUT_MS);
});

describe("closing a tunnel while the proxy still relays a connection", () => {
  /** Long enough for the relay to close its tunnel connection after its client socket closed. */
  const SETTLE_MS = 300;

  test("leaves no unhandled error behind when lwIP sends after the tunnel closed", async () => {
    const server = await startFakeWireGuardServer();
    const tunnel = await openTunnel(clientConfig(server), { onPeerEvent: () => undefined, log: () => undefined });
    const proxy = await startProxyServer(tunnel.connect, AUTHORIZATION, () => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const socket = await openProxyConnection(proxy);
      const reply = readUntil(socket, (text) => text.endsWith("ping"));
      socket.write(`CONNECT ${ECHO_HOST}:${ECHO_PORT} HTTP/1.1\r\nHost: ${ECHO_HOST}:${ECHO_PORT}\r\nProxy-Authorization: ${AUTHORIZATION}\r\n\r\n`);
      socket.write("ping");
      await reply;

      // The host's order when a profile change closes the tunnel: the proxy drops its clients, and their relays close
      // the tunnel connections only afterwards, so lwIP sends their FIN or RST after the tunnel has closed.
      proxy.close();
      tunnel.close();
      await Bun.sleep(SETTLE_MS);

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      server.close();
    }
  }, TEST_TIMEOUT_MS);
});

describe("a tunnel whose AllowedIPs cover only the server's network", () => {
  test("refuses destinations outside AllowedIPs, and the proxy answers 403", async () => {
    const server = await startFakeWireGuardServer();
    const tunnel = await openTunnel(clientConfig(server, { allowedIps: [parseCidr("10.8.0.0/24")!] }), {
      onPeerEvent: () => undefined,
      log: () => undefined,
    });
    const proxy = await startProxyServer(tunnel.connect, AUTHORIZATION, () => undefined);

    try {
      const refusal = await tunnel.connect("1.1.1.1", 80).catch((cause: unknown) => cause);
      const socket = await openProxyConnection(proxy);
      const reply = readUntil(socket, () => false);
      socket.write(`CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\nProxy-Authorization: ${AUTHORIZATION}\r\n\r\n`);

      expect(refusal).toBeInstanceOf(TunnelError);
      expect((refusal as TunnelError).kind).toBe("address_not_allowed");
      expect((await reply).startsWith("HTTP/1.1 403 Forbidden")).toBe(true);
    } finally {
      proxy.close();
      tunnel.close();
      server.close();
    }
  }, TEST_TIMEOUT_MS);
});
