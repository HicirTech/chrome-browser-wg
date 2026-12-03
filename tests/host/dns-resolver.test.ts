import { describe, expect, test } from "bun:test";
import type { UdpDatagram, UdpSocket, UdpTransport } from "tcpip";

import { parseIpAddress } from "../../src/host/net/ip-address";
import { createResolver, DnsLookupError } from "../../src/host/tunnel/dns-resolver";

const FIRST_SERVER = "10.8.0.53";
const SECOND_SERVER = "10.8.0.54";
const SHORT_TIMEOUT_MS = 50;
/** Response, recursion desired, recursion available. */
const REPLY_FLAGS = 0x8180;
const RCODE_NXDOMAIN = 3;
const RCODE_REFUSED = 5;

interface OpenedSocket {
  readonly queries: UdpDatagram[];
  closed: boolean;
}

const servers = (...addresses: string[]): Uint8Array[] => addresses.map((address) => parseIpAddress(address)!);

/** A UDP transport whose sockets hand every datagram written to them to `respond`, and deliver what it returns. */
const createFakeUdp = (respond: (query: UdpDatagram) => readonly UdpDatagram[]) => {
  const opened: OpenedSocket[] = [];

  const open = async (): Promise<UdpSocket> => {
    const socket: OpenedSocket = { queries: [], closed: false };
    let inbound!: ReadableStreamDefaultController<UdpDatagram>;
    opened.push(socket);

    return {
      readable: new ReadableStream<UdpDatagram>({ start: (controller) => void (inbound = controller) }),
      writable: new WritableStream<UdpDatagram>({
        write: (query) => {
          socket.queries.push(query);
          respond(query).forEach((datagram) => inbound.enqueue(datagram));
        },
      }),
      close: async () => {
        socket.closed = true;
        inbound.error(new Error("udp socket closed"));
      },
      [Symbol.asyncIterator]: () => {
        throw new Error("the resolver reads through readable");
      },
    };
  };

  return { udp: { open } satisfies UdpTransport, opened };
};

const withId = (data: Uint8Array, id: number): Uint8Array => {
  const copy = data.slice();
  new DataView(copy.buffer).setUint16(0, id);
  return copy;
};

/** The query turned into a reply with `rcode` and no records. */
const replyWithCode = (query: UdpDatagram, rcode: number): UdpDatagram => {
  const data = query.data.slice();
  new DataView(data.buffer).setUint16(2, REPLY_FLAGS | rcode);
  return { ...query, data };
};

/** The query turned into a reply with one A record, whose owner is a compression pointer to the question. */
const replyWithAddress = (query: UdpDatagram, address: readonly number[], ttlSeconds: number): UdpDatagram => {
  const record = query.data.length;
  const data = new Uint8Array(record + 16);
  const view = new DataView(data.buffer);
  data.set(query.data);
  view.setUint16(2, REPLY_FLAGS);
  view.setUint16(6, 1);
  data.set([0xc0, 0x0c, 0, 1, 0, 1], record);
  view.setUint32(record + 6, ttlSeconds);
  view.setUint16(record + 10, address.length);
  data.set(address, record + 12);
  return { ...query, data };
};

const failureOf = (lookup: Promise<string>): Promise<unknown> => lookup.catch((cause: unknown) => cause);

describe("createResolver", () => {
  test("returns the first address, keeps it for its TTL, and closes the socket", async () => {
    const { udp, opened } = createFakeUdp((query) => [replyWithAddress(query, [10, 1, 2, 3], 60)]);
    const resolve = createResolver(udp, servers(FIRST_SERVER));

    expect(await resolve("example.com")).toBe("10.1.2.3");
    expect(await resolve("EXAMPLE.com")).toBe("10.1.2.3");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.closed).toBe(true);
  });

  test("asks again when the answer's TTL is zero", async () => {
    const { udp, opened } = createFakeUdp((query) => [replyWithAddress(query, [10, 1, 2, 3], 0)]);
    const resolve = createResolver(udp, servers(FIRST_SERVER));

    await resolve("example.com");
    await resolve("example.com");

    expect(opened).toHaveLength(2);
    expect(opened.every((socket) => socket.closed)).toBe(true);
  });

  test("skips datagrams from another address or port, and replies to another query", async () => {
    const { udp } = createFakeUdp((query) => {
      const decoy = replyWithAddress(query, [10, 6, 6, 6], 60);
      const otherId = (new DataView(query.data.buffer, query.data.byteOffset).getUint16(0) + 1) & 0xffff;
      return [
        { ...decoy, host: "10.8.0.99" },
        { ...decoy, port: 5353 },
        { ...decoy, data: withId(decoy.data, otherId) },
        replyWithAddress(query, [10, 1, 2, 3], 60),
      ];
    });

    expect(await createResolver(udp, servers(FIRST_SERVER))("example.com")).toBe("10.1.2.3");
  });

  test("asks the next server when one refuses", async () => {
    const { udp, opened } = createFakeUdp((query) =>
      query.host === FIRST_SERVER ? [replyWithCode(query, RCODE_REFUSED)] : [replyWithAddress(query, [10, 1, 2, 3], 60)],
    );

    expect(await createResolver(udp, servers(FIRST_SERVER, SECOND_SERVER))("example.com")).toBe("10.1.2.3");
    expect(opened.map((socket) => socket.queries[0]?.host)).toEqual([FIRST_SERVER, SECOND_SERVER]);
  });

  test("reports why each server failed, and closes the socket of a server that stays silent", async () => {
    const { udp, opened } = createFakeUdp((query) => (query.host === FIRST_SERVER ? [replyWithCode(query, RCODE_REFUSED)] : []));
    const failure = await failureOf(createResolver(udp, servers(FIRST_SERVER, SECOND_SERVER), SHORT_TIMEOUT_MS)("example.com"));

    expect(failure).toBeInstanceOf(DnsLookupError);
    expect((failure as DnsLookupError).message).toBe(
      `no DNS server resolved example.com (${FIRST_SERVER}: the server answered REFUSED; ${SECOND_SERVER}: no answer within ${SHORT_TIMEOUT_MS} ms)`,
    );
    expect(opened.every((socket) => socket.closed)).toBe(true);
  });

  test("stops at a name that does not exist", async () => {
    const { udp, opened } = createFakeUdp((query) => [replyWithCode(query, RCODE_NXDOMAIN)]);
    const failure = await failureOf(createResolver(udp, servers(FIRST_SERVER, SECOND_SERVER))("missing.example"));

    expect(failure).toBeInstanceOf(DnsLookupError);
    expect((failure as DnsLookupError).message).toBe("missing.example does not exist");
    expect(opened).toHaveLength(1);
  });

  test("refuses a name DNS cannot carry without sending anything", async () => {
    const { udp, opened } = createFakeUdp(() => []);
    const failure = await failureOf(createResolver(udp, servers(FIRST_SERVER))("a..b"));

    expect(failure).toBeInstanceOf(DnsLookupError);
    expect(opened).toHaveLength(0);
  });
});
