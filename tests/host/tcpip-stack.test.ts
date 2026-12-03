/** The patched tcpip.wasm (vendor/tcpip) under the conditions a real network brings: reordering, fragments and a
 *  receiver that stops reading. Each case fails with tcpip.js 0.4.1 as published. */

import { describe, expect, test } from "bun:test";
import type { NetworkStack, TcpConnection } from "tcpip";

import {
  fragmentIpv4,
  hasValidTcpChecksum,
  isTcpSyn,
  tcpOptionKinds,
  tcpPayloadLength,
  tcpWindowField,
} from "../fakes/ip-packets";
import { linkStacks, SERVER_ADDRESS, type PacketHook } from "../fakes/linked-stacks";

const PORT = 9;
const UDP_PORT = 5000;
const TEST_TIMEOUT_MS = 15 * 1000;
/** TCP_WND of the patched build (vendor/tcpip/tcpip-0.4.1.patch). */
const RECEIVE_WINDOW_BYTES = 512 * 1024;
const TCP_OPTION_WINDOW_SCALE = 3;
/** Larger than the 1500-byte packets the test splits at, so the datagram has to be fragmented. */
const FRAGMENTED_DATAGRAM_BYTES = 3000;
const FIRST_FRAGMENT_PAYLOAD_BYTES = 1480;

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

describe("tcpip.js with the patched tcpip.wasm", () => {
  test("delivers every byte when two segments arrive out of order", async () => {
    let dataSegments = 0;
    let held: Uint8Array | null = null;
    const swapSecondAndThird: PacketHook = (packet) => {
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
    const { client, server } = await linkStacks({ toClient: swapSecondAndThird });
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

    expect(dataSegments).toBeGreaterThan(3);
    expect(firstDifference(received, sent)).toBe(-1);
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
});
