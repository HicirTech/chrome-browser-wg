/** tcpip.js as patched here (vendor/tcpip/tcpip.wasm, patches/tcpip@0.4.1.patch) under the conditions a real network
 *  brings: reordering, fragments, a receiver that stops reading, long transfers and reconnects. Each case fails with
 *  tcpip.js 0.4.1 as published. */

import { describe, expect, spyOn, test } from "bun:test";
import { createStack, type NetworkStack, type TcpConnection } from "tcpip";

import {
  fragmentIpv4,
  hasValidTcpChecksum,
  isTcpFin,
  isTcpReset,
  isTcpSyn,
  tcpAcknowledgementNumber,
  tcpOptionKinds,
  tcpPayloadLength,
  tcpSequenceNumber,
  tcpWindowField,
} from "../fakes/ip-packets";
import { linkStacks, SERVER_ADDRESS, type PacketHook } from "../fakes/linked-stacks";

const PORT = 9;
const UDP_PORT = 5000;
const TEST_TIMEOUT_MS = 15 * 1000;
/** TCP_WND of the patched build (vendor/tcpip/tcpip-0.4.1.patch). */
const RECEIVE_WINDOW_BYTES = 512 * 1024;
/** More than the 46,720-byte send buffer (TCP_SND_BUF) the patch set before, within the 128 KiB it sets now. */
const UNACKNOWLEDGED_BYTES = 96 * 1024;
/** lwIP queues a write at once while its send buffer has room; one still pending after this waits for acknowledgements. */
const QUEUE_WAIT_MS = 2000;
const TCP_OPTION_WINDOW_SCALE = 3;
const TCP_OPTION_SACK_PERMITTED = 4;
const TCP_OPTION_SACK = 5;
/** Larger than the 1500-byte packets the test splits at, so the datagram has to be fragmented. */
const FRAGMENTED_DATAGRAM_BYTES = 3000;
const FIRST_FRAGMENT_PAYLOAD_BYTES = 1480;
const SENT_CHUNK_BYTES = 128 * 1024;
const SENT_CHUNKS = 64;
/** Far below the 8 MiB the published JavaScript keeps of the chunks above. */
const MAX_SEND_GROWTH_BYTES = 2 * 1024 * 1024;
/** Collection is not immediate: a closed stack has taken up to five full collections to go. */
const GC_ATTEMPTS = 50;
const GC_PAUSE_MS = 20;
/** No service listens there, so the peer refuses with a reset. */
const CLOSED_PORT = 10;
/** A refused attempt is reported at once; before the patch it never was. */
const FAST_FAILURE_MS = 2000;
/** More than a connection's readable buffers (one 1448-byte segment): the rest stays unread, so closing resets. */
const UNREAD_BYTES = 64 * 1024;
/** Each queues a full send buffer, 91 segments, that the peer never acknowledges; together they need more than the
 *  4,096 segments (MEMP_NUM_TCP_SEG) a stack's connections share, so the last ones find none left. */
const HOGGED_BYTES = 128 * 1024;
const SEGMENT_HOGGING_CONNECTIONS = 50;
/** The last connections above, which find no segment for their first write. */
const STARVED_CONNECTIONS = 4;
/** Closing these with data still unread resets them, which frees their segments at once. */
const FREED_CONNECTIONS = 20;

/** Bytes 0, 1, ... 250, 0, 1, ...: a byte that goes missing or moves shows at its offset. */
const pattern = (length: number): Uint8Array => Uint8Array.from({ length }, (_, index) => index % 251);

/** Index of the first byte where the two differ, -1 when they are equal. */
const firstDifference = (actual: Uint8Array, expected: Uint8Array): number => {
  const shared = Math.min(actual.length, expected.length);

  for (let index = 0; index < shared; index += 1) {
    if (actual[index] !== expected[index]) {
      return index;
    }
  }

  return actual.length === expected.length ? -1 : shared;
};

const readAll = async (connection: TcpConnection): Promise<Uint8Array> => {
  const reader = connection.readable.getReader();
  const chunks: Uint8Array[] = [];

  for (let result = await reader.read(); !result.done; result = await reader.read()) {
    chunks.push(result.value);
  }

  return new Uint8Array(Buffer.concat(chunks));
};

/** For more than one connection, call the returned function before connecting: tcpip.js's listener drops a connection
 *  that arrives while it is between two reads. */
const acceptOne = async (stack: NetworkStack): Promise<() => Promise<TcpConnection>> => {
  const listener = await stack.tcp.listen({ port: PORT });
  const iterator = listener[Symbol.asyncIterator]();

  return async () => {
    const next = await iterator.next();

    if (next.done === true) {
      throw new Error("the listener closed before a connection arrived");
    }

    return next.value;
  };
};

/** Holds back the second data segment until the third has passed. */
const swappingSecondAndThird = (): { readonly hook: PacketHook; readonly dataSegments: () => number } => {
  let dataSegments = 0;
  let held: Uint8Array | null = null;
  const hook: PacketHook = (packet) => {
    if (tcpPayloadLength(packet) === 0) {
      return [packet];
    }

    dataSegments += 1;

    if (dataSegments === 2) {
      held = packet;
      return [];
    }

    const late = held;
    held = null;
    return late === null ? [packet] : [packet, late];
  };

  return { hook, dataSegments: () => dataSegments };
};

describe("tcpip.js with the patched tcpip.wasm", () => {
  test("delivers every byte when two segments arrive out of order", async () => {
    const swap = swappingSecondAndThird();
    const { client, server } = await linkStacks({ toClient: swap.hook });
    const sent = pattern(64 * 1024);
    const accept = await acceptOne(server);

    const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    const served = accept().then(async (serverSide) => {
      const writer = serverSide.writable.getWriter();
      await writer.write(sent);
      await writer.close();
    });
    const received = await readAll(connection);
    await served;

    expect(swap.dataSegments()).toBeGreaterThan(3);
    expect(firstDifference(received, sent)).toBe(-1);
  }, TEST_TIMEOUT_MS);

  test("acknowledges a segment that arrives out of order selectively (SACK)", async () => {
    const swap = swappingSecondAndThird();
    const syns: Uint8Array[] = [];
    const acknowledgements: Uint8Array[] = [];
    const { client, server } = await linkStacks({
      toServer: (packet) => {
        (isTcpSyn(packet) ? syns : acknowledgements).push(packet);
        return [packet];
      },
      toClient: swap.hook,
    });
    const accept = await acceptOne(server);
    const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    const served = accept().then(async (serverSide) => {
      const writer = serverSide.writable.getWriter();
      await writer.write(pattern(64 * 1024));
      await writer.close();
    });
    await readAll(connection);
    await served;

    // Without SACK the sender learns of one lost segment per round trip; with a few percent lost, as on a WireGuard
    // path at full speed, a download then crawled at a fraction of the line's speed.
    expect(tcpOptionKinds(syns[0] ?? new Uint8Array(0))).toContain(TCP_OPTION_SACK_PERMITTED);
    expect(acknowledgements.some((packet) => tcpOptionKinds(packet).includes(TCP_OPTION_SACK))).toBe(true);
  }, TEST_TIMEOUT_MS);

  test("sends small writes intact after the receiver's window closed", async () => {
    const outbound: Uint8Array[] = [];
    const windowClosed = Promise.withResolvers<void>();
    const { client, server } = await linkStacks({
      toServer: (packet) => {
        if (tcpPayloadLength(packet) > 0) {
          outbound.push(packet);
        }

        return [packet];
      },
      toClient: (packet) => {
        if (packet[9] === 6 && tcpWindowField(packet) === 0) {
          windowClosed.resolve();
        }

        return [packet];
      },
    });
    const accept = await acceptOne(server);
    const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    const serverSide = await accept();
    const writer = connection.writable.getWriter();
    const sent = new Uint8Array([...pattern(RECEIVE_WINDOW_BYTES), ...new Uint8Array(100).fill(1), ...new Uint8Array(100).fill(2)]);

    // With the window full and acknowledged, the next write waits in a segment of its own, and lwIP appends the one
    // after it to that segment as a second pbuf.
    await writer.write(sent.subarray(0, RECEIVE_WINDOW_BYTES));
    await windowClosed.promise;
    await Bun.sleep(50);
    await writer.write(sent.subarray(RECEIVE_WINDOW_BYTES, RECEIVE_WINDOW_BYTES + 100));
    await writer.write(sent.subarray(RECEIVE_WINDOW_BYTES + 100));
    await writer.close();
    const received = await readAll(serverSide);

    expect(firstDifference(received, sent)).toBe(-1);
    expect(outbound.filter((packet) => !hasValidTcpChecksum(packet))).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  test("delivers a UDP datagram that arrives in two fragments in one piece", async () => {
    const { client, server } = await linkStacks({
      toServer: (packet) => (packet.length > FRAGMENTED_DATAGRAM_BYTES ? fragmentIpv4(packet, FIRST_FRAGMENT_PAYLOAD_BYTES) : [packet]),
    });
    const serverSocket = await server.udp.open({ port: UDP_PORT });
    const clientSocket = await client.udp.open();
    const sent = pattern(FRAGMENTED_DATAGRAM_BYTES);

    await clientSocket.writable.getWriter().write({ host: SERVER_ADDRESS, port: UDP_PORT, data: sent });
    const { value } = await serverSocket.readable.getReader().read();

    expect(firstDifference(value?.data ?? new Uint8Array(0), sent)).toBe(-1);
  }, TEST_TIMEOUT_MS);

  test("offers window scaling, so a receive window can exceed 64 KiB", async () => {
    const syns: Uint8Array[] = [];
    const { client, server } = await linkStacks({
      toServer: (packet) => {
        if (isTcpSyn(packet)) {
          syns.push(packet);
        }

        return [packet];
      },
    });
    await acceptOne(server);
    await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });

    expect(syns.length).toBeGreaterThan(0);
    expect(tcpOptionKinds(syns[0] ?? new Uint8Array(0))).toContain(TCP_OPTION_WINDOW_SCALE);
  }, TEST_TIMEOUT_MS);

  test("queues 96 KiB of writes that the peer has not acknowledged yet", async () => {
    let acknowledging = true;
    const { client, server } = await linkStacks({
      // Once the connection is up nothing reaches the client, so whatever it sends stays unacknowledged.
      toClient: (packet) => (acknowledging ? [packet] : []),
    });
    const accept = await acceptOne(server);
    const accepted = accept();
    const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    await accepted;
    acknowledging = false;

    const write = connection.writable.getWriter().write(pattern(UNACKNOWLEDGED_BYTES));
    const outcome = await Promise.race([write.then(() => "queued"), Bun.sleep(QUEUE_WAIT_MS).then(() => "waiting for acknowledgements")]);

    expect(outcome).toBe("queued");
  }, TEST_TIMEOUT_MS);
});

/** tcpip offers no handle on a stack's WebAssembly memory; the instantiation it awaits does. */
const recordInstantiations = () => spyOn(WebAssembly, "instantiateStreaming");

const memoryOfInstantiation = async (spy: ReturnType<typeof recordInstantiations>, index: number): Promise<WebAssembly.Memory> => {
  const result = spy.mock.results[index];

  if (result?.type !== "return") {
    throw new Error(`no WebAssembly instantiation ${index}`);
  }

  const { instance } = await result.value;
  return instance.exports.memory as WebAssembly.Memory;
};

describe("tcpip.js with the patched JavaScript", () => {
  test("frees its copy of what a TCP connection sends", async () => {
    const instantiations = recordInstantiations();

    try {
      const { client, server } = await linkStacks();
      const clientMemory = await memoryOfInstantiation(instantiations, 0);
      const accept = await acceptOne(server);
      const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
      const drained = accept().then(readAll);
      const writer = connection.writable.getWriter();
      const before = clientMemory.buffer.byteLength;

      for (let chunk = 0; chunk < SENT_CHUNKS; chunk += 1) {
        await writer.write(new Uint8Array(SENT_CHUNK_BYTES));
      }

      await writer.close();

      expect((await drained).length).toBe(SENT_CHUNKS * SENT_CHUNK_BYTES);
      expect(clientMemory.buffer.byteLength - before).toBeLessThan(MAX_SEND_GROWTH_BYTES);
    } finally {
      instantiations.mockRestore();
    }
  }, TEST_TIMEOUT_MS);

  test("lets a closed stack's WebAssembly instance be garbage-collected", async () => {
    const instantiations = recordInstantiations();
    const memory = await (async () => {
      const stack = await createStack();
      stack.close();
      return new WeakRef(await memoryOfInstantiation(instantiations, 0));
    })();
    instantiations.mockClear();
    instantiations.mockRestore();

    for (let attempt = 0; attempt < GC_ATTEMPTS && memory.deref() !== undefined; attempt += 1) {
      await Bun.sleep(GC_PAUSE_MS);
      Bun.gc(true);
    }

    expect(memory.deref()).toBeUndefined();
  }, TEST_TIMEOUT_MS);
});

const outcomeOf = (operation: Promise<unknown>): Promise<string> =>
  operation.then(
    () => "succeeded",
    (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
  );

describe("tcpip.js with connections that end abnormally", () => {
  test("fails the read and the write of a connection the peer resets", async () => {
    let resets = 0;
    const { client, server } = await linkStacks({
      toClient: (packet) => {
        resets += isTcpReset(packet) ? 1 : 0;
        return [packet];
      },
    });
    const accept = await acceptOne(server);
    const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    const serverSide = await accept();
    const writer = connection.writable.getWriter();
    const reader = connection.readable.getReader();

    await writer.write(new Uint8Array(64 * 1024));
    // Closing with received data still unread makes lwIP answer with a reset.
    await serverSide.close();
    const read = await outcomeOf(reader.read());
    const write = await outcomeOf(writer.write(new Uint8Array(64 * 1024)));

    expect(resets).toBeGreaterThan(0);
    expect(read).toStartWith("tcp connection failed");
    expect(write).toStartWith("tcp connection failed");
    expect(await outcomeOf(connection.close())).toBe("succeeded");
  }, TEST_TIMEOUT_MS);

  test("leaves newer connections intact when a connection with unread data is closed twice", async () => {
    const { client, server } = await linkStacks();
    const accept = await acceptOne(server);
    const first = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    const firstServerSide = await accept();

    // The write resolves only after the client acknowledged data it has not read, so closing makes lwIP reset the
    // connection and free its pcb at once. A second close that reached lwIP would free the pcb again, and every newer
    // connection would then get that same pcb.
    await firstServerSide.writable.getWriter().write(new Uint8Array(UNREAD_BYTES));
    await first.close();
    await first.close();

    const sent = [pattern(10_000), pattern(20_000)];
    const newer = [];

    for (const data of sent) {
      const accepted = accept();
      const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
      const writer = (await accepted).writable.getWriter();
      await writer.write(data);
      await writer.close();
      newer.push(connection);
    }

    const received = await Promise.all(newer.map(readAll));

    expect(firstDifference(received[0] ?? new Uint8Array(0), sent[0] ?? new Uint8Array(0))).toBe(-1);
    expect(firstDifference(received[1] ?? new Uint8Array(0), sent[1] ?? new Uint8Array(0))).toBe(-1);
  }, TEST_TIMEOUT_MS);

  test("keeps the data received before the peer closed when our side shuts down writing afterwards", async () => {
    let finEnd: number | null = null;
    const finAcknowledged = Promise.withResolvers<void>();
    const { client, server } = await linkStacks({
      toClient: (packet) => {
        if (isTcpFin(packet)) {
          finEnd = (tcpSequenceNumber(packet) + tcpPayloadLength(packet) + 1) % 2 ** 32;
        }

        return [packet];
      },
      toServer: (packet) => {
        if (finEnd !== null && tcpAcknowledgementNumber(packet) === finEnd) {
          finAcknowledged.resolve();
        }

        return [packet];
      },
    });
    const accept = await acceptOne(server);
    const accepted = accept();
    const connection = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
    const writer = (await accepted).writable.getWriter();
    const sent = pattern(UNREAD_BYTES);

    await writer.write(sent);
    await writer.close();
    await finAcknowledged.promise;
    // Nothing is read yet. lwIP holds the connection in CLOSE_WAIT, so shutting down writing now ends it, and lwIP
    // reports that close; before the patch, that failed the readable and dropped the data it still held.
    await connection.writable.getWriter().close();

    expect(firstDifference(await readAll(connection), sent)).toBe(-1);
  }, TEST_TIMEOUT_MS);

  test("fails a connection attempt the peer refuses at once", async () => {
    const { client } = await linkStacks();
    const started = performance.now();
    const attempt = await outcomeOf(client.tcp.connect({ host: SERVER_ADDRESS, port: CLOSED_PORT }));

    expect(attempt).toBe("tcp failed to connect");
    expect(performance.now() - started).toBeLessThan(FAST_FAILURE_MS);
  }, TEST_TIMEOUT_MS);
});

describe("tcpip.js with many connections sending at once", () => {
  test("sends a write that found lwIP out of segments once other connections free theirs", async () => {
    let holding = true;
    const { client, server } = await linkStacks({
      // Until released, nothing the server sends arrives, so the segments it queues stay taken.
      toClient: (packet) => (holding && tcpPayloadLength(packet) > 0 ? [] : [packet]),
    });
    const accept = await acceptOne(server);
    const pairs: { readonly clientSide: TcpConnection; readonly serverSide: TcpConnection }[] = [];

    for (let index = 0; index < SEGMENT_HOGGING_CONNECTIONS; index += 1) {
      const accepted = accept();
      const clientSide = await client.tcp.connect({ host: SERVER_ADDRESS, port: PORT });
      const serverSide = await accepted;
      await clientSide.writable.getWriter().write(new Uint8Array(UNREAD_BYTES));
      pairs.push({ clientSide, serverSide });
    }

    const sent = pattern(HOGGED_BYTES);

    for (const { serverSide } of pairs) {
      const writer = serverSide.writable.getWriter();
      // The freed connections' writes fail when they are reset below.
      void writer
        .write(sent)
        .then(() => writer.close())
        .catch(() => undefined);
    }

    // Every segment is taken now. Resetting the first connections frees theirs; then let packets through again.
    await Promise.all(pairs.slice(0, FREED_CONNECTIONS).map(({ serverSide }) => serverSide.close()));
    holding = false;
    const received = await Promise.all(pairs.slice(-STARVED_CONNECTIONS).map(({ clientSide }) => readAll(clientSide)));

    expect(received.map((data) => firstDifference(data, sent))).toEqual(new Array(STARVED_CONNECTIONS).fill(-1));
  }, TEST_TIMEOUT_MS);
});
