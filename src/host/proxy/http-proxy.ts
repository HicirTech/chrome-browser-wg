/** The local HTTP proxy Chrome sends routed requests to. It listens on 127.0.0.1 only and serves nothing without the
 *  per-run credentials, so other programs on the machine cannot use the tunnel. HTTPS and WebSockets arrive as
 *  CONNECT; plain HTTP arrives in absolute form and is forwarded one request per connection. */

import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import type { TcpConnection } from "tcpip";

import { PROXY_PRIMING_HOST, PROXY_PRIMING_STATUS } from "../../shared/host-protocol";
import { describeError } from "../../shared/timeout";
import { TunnelError, type TunnelErrorKind } from "../tunnel/tunnel";
import { forwardedHead, isAuthorized, parseRequestHead, targetOf, type ParsedHead } from "./request-head";

export type Dial = (host: string, port: number) => Promise<TcpConnection>;

export interface ProxyServer {
  readonly port: number;
  /** Stops listening and drops every open connection. */
  readonly close: () => void;
}

const STATUS_TEXT = {
  204: "No Content",
  400: "Bad Request",
  403: "Forbidden",
  407: "Proxy Authentication Required",
  431: "Request Header Fields Too Large",
  502: "Bad Gateway",
  504: "Gateway Timeout",
} as const;

type ProxyStatus = keyof typeof STATUS_TEXT;

const STATUS_FOR_TUNNEL_ERROR: Readonly<Record<TunnelErrorKind, ProxyStatus>> = {
  endpoint_unresolved: 502,
  handshake_timeout: 502,
  dns_failed: 502,
  address_not_allowed: 403,
  connect_timeout: 504,
};

const reply = (client: Socket, status: ProxyStatus, extraHeaders: readonly string[] = []): void => {
  // A 204 carries no Content-Length (RFC 9110, section 8.6).
  const length = status === 204 ? [] : ["Content-Length: 0"];
  const lines = [`HTTP/1.1 ${status} ${STATUS_TEXT[status]}`, ...extraHeaders, ...length, "Connection: close"];
  client.end(`${lines.join("\r\n")}\r\n\r\n`);
};

/** Leaves no listener behind: a download waits for 'drain' thousands of times on one socket. */
const waitForDrainOrClose = (client: Socket): Promise<void> =>
  new Promise((resolve) => {
    const settle = (): void => {
      client.off("drain", settle);
      client.off("close", settle);
      resolve();
    };

    client.on("drain", settle);
    client.on("close", settle);
  });

/** Copies bytes both ways until both sides are done; a FIN from one side is passed on as a FIN to the other. */
const relay = async (client: Socket, upstream: TcpConnection, initial: readonly Uint8Array[]): Promise<void> => {
  const writer = upstream.writable.getWriter();
  const reader = upstream.readable.getReader();
  const abort = (): void => {
    client.destroy();
    upstream.close().catch(() => undefined);
  };

  client.on("data", (chunk: Buffer) => {
    client.pause();
    writer.write(chunk).then(() => client.resume(), abort);
  });
  client.on("end", () => writer.close().catch(() => undefined));
  client.on("close", () => upstream.close().catch(() => undefined));

  try {
    for (const chunk of initial) {
      await writer.write(chunk);
    }

    client.resume();

    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      // What arrives within one turn of the event loop leaves in one write: a write per 1448-byte segment took more
      // CPU than anything else in a download.
      if (client.writableCorked === 0) {
        client.cork();
        setImmediate(() => client.uncork());
      }

      if (!client.write(result.value)) {
        await waitForDrainOrClose(client);
      }
    }

    client.end();
  } catch {
    abort();
  }
};

const serve = async (
  client: Socket,
  head: ParsedHead,
  received: Buffer,
  dial: Dial,
  expectedAuthorization: string,
  log: (message: string) => void,
): Promise<void> => {
  if (head === "incomplete" || head === "malformed") {
    return reply(client, 400);
  }

  if (head === "too_large") {
    return reply(client, 431);
  }

  if (!isAuthorized(head, expectedAuthorization)) {
    return reply(client, 407, ['Proxy-Authenticate: Basic realm="wg-split"']);
  }

  const target = targetOf(head);

  if (target === null) {
    return reply(client, 400);
  }

  // The extension's priming request has done its job once the browser sent the credentials.
  if (target.host === PROXY_PRIMING_HOST) {
    return reply(client, PROXY_PRIMING_STATUS);
  }

  let upstream: TcpConnection;

  try {
    upstream = await dial(target.host, target.port);
  } catch (cause) {
    log(`proxy: ${target.host}:${target.port} failed: ${describeError(cause)}`);
    return reply(client, cause instanceof TunnelError ? STATUS_FOR_TUNNEL_ERROR[cause.kind] : 502);
  }

  const rest = received.subarray(head.length);

  if (target.kind === "tunnel") {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  }

  const initial = target.kind === "tunnel" ? [rest] : [forwardedHead(head, target.path), rest];
  await relay(client, upstream, initial.filter((chunk) => chunk.byteLength > 0));
};

const acceptClient = (client: Socket, dial: Dial, expectedAuthorization: string, log: (message: string) => void): void => {
  let received = Buffer.alloc(0);

  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);
    const head = parseRequestHead(received);

    if (head === "incomplete") {
      return;
    }

    client.off("data", onData);
    client.pause();
    serve(client, head, received, dial, expectedAuthorization, log).catch((cause: unknown) => {
      log(`proxy: request failed: ${describeError(cause)}`);
      client.destroy();
    });
  };

  client.on("data", onData);
  client.on("error", () => client.destroy());
};

export const startProxyServer = async (
  dial: Dial,
  expectedAuthorization: string,
  log: (message: string) => void,
): Promise<ProxyServer> => {
  const clients = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    acceptClient(client, dial, expectedAuthorization, log);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (address === null || typeof address === "string") {
    throw new Error("proxy: the server has no TCP port");
  }

  const close = (): void => {
    server.close();
    clients.forEach((client) => client.destroy());
  };

  return { port: address.port, close };
};
