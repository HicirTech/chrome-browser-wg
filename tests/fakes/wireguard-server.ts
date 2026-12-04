/** A WireGuard server for end-to-end tests: the fake responder on a real localhost UDP socket, in front of a second
 *  tcpip.js stack at 10.8.0.1 that offers DNS (echo.test → 10.8.0.1, and blocked.test → 0.0.0.0 as a DNS filter
 *  answers for a name it blocks), a TCP echo service on port 7 and an HTTP service on port 80. */

import { createDns } from "@tcpip/dns";
import { createStack, type TcpConnection } from "tcpip";

import { trimIpPacket } from "../../src/host/net/ip-packet";
import { MessageType } from "../../src/host/wireguard/constants";
import type { Session } from "../../src/host/wireguard/session";
import { createFakeResponder } from "./wireguard-responder";

export const SERVER_TUNNEL_ADDRESS = "10.8.0.1";
export const ECHO_HOST = "echo.test";
export const BLOCKED_HOST = "blocked.test";
export const ECHO_PORT = 7;
export const HTTP_PORT = 80;
export const HTTP_BODY = "hello through the tunnel";

export interface FakeWireGuardServer {
  readonly port: number;
  readonly publicKey: Uint8Array;
  readonly close: () => void;
}

interface ClientPath {
  readonly port: number;
  readonly address: string;
  readonly session: Session;
}

const serveEcho = async (stack: Awaited<ReturnType<typeof createStack>>): Promise<void> => {
  const listener = await stack.tcp.listen({ port: ECHO_PORT });
  void (async () => {
    for await (const connection of listener) {
      void connection.readable.pipeTo(connection.writable).catch(() => undefined);
    }
  })();
};

const answerHttp = async (connection: TcpConnection): Promise<void> => {
  const reader = connection.readable.getReader();
  let head = "";

  while (!head.includes("\r\n\r\n")) {
    const { value, done } = await reader.read();

    if (done) {
      return;
    }

    head += new TextDecoder().decode(value);
  }

  const writer = connection.writable.getWriter();
  await writer.write(new TextEncoder().encode(`HTTP/1.1 200 OK\r\nContent-Length: ${HTTP_BODY.length}\r\nConnection: close\r\n\r\n${HTTP_BODY}`));
  await writer.close();
};

const serveHttp = async (stack: Awaited<ReturnType<typeof createStack>>): Promise<void> => {
  const listener = await stack.tcp.listen({ port: HTTP_PORT });
  void (async () => {
    for await (const connection of listener) {
      void answerHttp(connection).catch(() => undefined);
    }
  })();
};

export const startFakeWireGuardServer = async (): Promise<FakeWireGuardServer> => {
  const responder = createFakeResponder();
  const stack = await createStack();
  const tun = await stack.interfaces.createTun({ ip: `${SERVER_TUNNEL_ADDRESS}/0` });
  const tunWriter = tun.writable.getWriter();
  const tunReader = tun.readable.getReader();
  let client: ClientPath | null = null;

  const socket = await Bun.udpSocket({
    hostname: "127.0.0.1",
    binaryType: "uint8array",
    socket: {
      data: (_socket, datagram, port, address) => {
        if (datagram[0] === MessageType.initiation) {
          const accepted = responder.accept(datagram, performance.now());
          client = accepted === null ? client : { port, address, session: accepted.session };
          accepted !== null && socket.send(accepted.response, port, address);
          return;
        }

        const plaintext = datagram[0] === MessageType.transportData ? client?.session.open(datagram) : null;
        const packet = plaintext ? trimIpPacket(plaintext) : null;

        if (packet !== null) {
          void tunWriter.write(packet);
        }
      },
    },
  });

  const forwardToClient = async (): Promise<void> => {
    for (let result = await tunReader.read(); !result.done; result = await tunReader.read()) {
      const message = client?.session.seal(result.value);

      if (client !== null && message) {
        socket.send(message, client.port, client.address);
      }
    }
  };

  void forwardToClient();

  const { serve } = await createDns(stack.udp);
  await serve({
    request: async ({ name, type }) => {
      if (type !== "A") {
        return undefined;
      }

      if (name === ECHO_HOST) {
        return { type: "A", ip: SERVER_TUNNEL_ADDRESS, ttl: 60 };
      }

      return name === BLOCKED_HOST ? { type: "A", ip: "0.0.0.0", ttl: 60 } : undefined;
    },
  });
  await serveEcho(stack);
  await serveHttp(stack);

  return {
    port: socket.port,
    publicKey: responder.publicKey,
    close: () => {
      socket.close();
      tunReader.cancel().catch(() => undefined);
      stack.close();
    },
  };
};
