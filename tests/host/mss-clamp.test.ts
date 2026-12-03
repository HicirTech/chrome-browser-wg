import { describe, expect, test } from "bun:test";

import { clampMssInPlace, mssForMtu } from "../../src/host/tunnel/mss-clamp";

const TCP_FLAG_SYN = 0x02;
const TCP_FLAG_ACK = 0x10;

/** One's-complement sum over the IPv4 pseudo-header and the TCP segment; a correct checksum makes it 0xffff. */
const segmentSum = (packet: Uint8Array): number => {
  const tcpLength = packet.byteLength - 20;
  let sum = 6 + tcpLength;
  const words = [...packet.subarray(12, 20), ...packet.subarray(20)];

  for (let index = 0; index < words.length; index += 2) {
    sum += ((words[index] ?? 0) << 8) | (words[index + 1] ?? 0);
  }

  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }

  return sum;
};

/** An IPv4 TCP segment with one MSS option and a correct checksum. */
const tcpSegment = (flags: number, mss: number): Uint8Array => {
  const packet = new Uint8Array(44);
  const view = new DataView(packet.buffer);
  packet[0] = 0x45;
  view.setUint16(2, packet.byteLength);
  packet[9] = 6;
  packet.set([10, 8, 0, 5], 12);
  packet.set([1, 1, 1, 1], 16);
  view.setUint16(20, 50000);
  view.setUint16(22, 443);
  packet[32] = 6 << 4;
  packet[33] = flags;
  packet.set([2, 4, mss >> 8, mss & 0xff], 40);
  view.setUint16(36, ~segmentSum(packet) & 0xffff);
  return packet;
};

const mssOf = (packet: Uint8Array): number => new DataView(packet.buffer).getUint16(42);

describe("clampMssInPlace", () => {
  const maxMss = mssForMtu(1420);

  test("lowers the MSS of a SYN and keeps the checksum valid", () => {
    const syn = tcpSegment(TCP_FLAG_SYN, 1460);

    clampMssInPlace(syn, maxMss);

    expect(maxMss).toBe(1380);
    expect(mssOf(syn)).toBe(1380);
    expect(segmentSum(syn)).toBe(0xffff);
  });

  test("clamps a SYN-ACK the same way", () => {
    const synAck = tcpSegment(TCP_FLAG_SYN | TCP_FLAG_ACK, 1460);

    clampMssInPlace(synAck, maxMss);

    expect(mssOf(synAck)).toBe(1380);
    expect(segmentSum(synAck)).toBe(0xffff);
  });

  test("leaves a SYN whose MSS already fits, and any segment without SYN, untouched", () => {
    const smallSyn = tcpSegment(TCP_FLAG_SYN, 1200);
    const ack = tcpSegment(TCP_FLAG_ACK, 1460);
    const before = [smallSyn.slice(), ack.slice()];

    clampMssInPlace(smallSyn, maxMss);
    clampMssInPlace(ack, maxMss);

    expect([smallSyn, ack]).toEqual(before);
  });
});
