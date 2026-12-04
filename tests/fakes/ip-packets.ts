/** Minimal IPv4 packets for tests, and checks on the packets a stack emits. */

const IPV4_HEADER_BYTES = 20;
const PROTOCOL_TCP = 6;
const TCP_FLAG_FIN = 0x01;
const TCP_FLAG_SYN = 0x02;
const TCP_FLAG_RST = 0x04;
const TCP_OPTION_END = 0;
const TCP_OPTION_NOP = 1;
const FLAG_MORE_FRAGMENTS = 0x2000;
const FRAGMENT_OFFSET_UNIT = 8;

export interface Ipv4PacketFields {
  readonly source: readonly [number, number, number, number];
  readonly destination: readonly [number, number, number, number];
  readonly protocol: number;
  readonly payload: Uint8Array;
}

/** Only the fields the code under test reads are meaningful. */
export const ipv4Packet = (fields: Partial<Ipv4PacketFields> = {}): Uint8Array => {
  const { source = [10, 8, 0, 1], destination = [10, 8, 0, 5], protocol = 17, payload = new Uint8Array(8) } = fields;
  const packet = new Uint8Array(20 + payload.byteLength);
  packet[0] = 0x45;
  new DataView(packet.buffer).setUint16(2, packet.byteLength);
  packet[8] = 64;
  packet[9] = protocol;
  packet.set(source, 12);
  packet.set(destination, 16);
  packet.set(payload, 20);
  return packet;
};

const readUint16 = (bytes: Uint8Array, offset: number): number => ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
const readUint32 = (bytes: Uint8Array, offset: number): number => readUint16(bytes, offset) * 0x10000 + readUint16(bytes, offset + 2);

/** RFC 1071 sum of 16-bit words, an odd last byte padded with zero, folded to 16 bits. */
const onesComplementSum = (bytes: Uint8Array, start: number, end: number, initial = 0): number => {
  let sum = initial;

  for (let offset = start; offset < end; offset += 2) {
    sum += offset + 1 < end ? readUint16(bytes, offset) : (bytes[offset] ?? 0) << 8;
  }

  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }

  return sum;
};

const headerLength = (packet: Uint8Array): number => ((packet[0] ?? 0) & 0x0f) * 4;
const tcpHeaderLength = (packet: Uint8Array): number => ((packet[headerLength(packet) + 12] ?? 0) >> 4) * 4;
const isTcp = (packet: Uint8Array): boolean => packet[9] === PROTOCOL_TCP;

export const tcpPayloadLength = (packet: Uint8Array): number =>
  isTcp(packet) ? readUint16(packet, 2) - headerLength(packet) - tcpHeaderLength(packet) : 0;

const hasTcpFlag = (packet: Uint8Array, flag: number): boolean =>
  isTcp(packet) && ((packet[headerLength(packet) + 13] ?? 0) & flag) !== 0;

export const isTcpSyn = (packet: Uint8Array): boolean => hasTcpFlag(packet, TCP_FLAG_SYN);

export const isTcpReset = (packet: Uint8Array): boolean => hasTcpFlag(packet, TCP_FLAG_RST);

export const isTcpFin = (packet: Uint8Array): boolean => hasTcpFlag(packet, TCP_FLAG_FIN);

export const tcpSequenceNumber = (packet: Uint8Array): number => readUint32(packet, headerLength(packet) + 4);

export const tcpAcknowledgementNumber = (packet: Uint8Array): number => readUint32(packet, headerLength(packet) + 8);

/** The advertised window as it appears on the wire, before any window scaling. */
export const tcpWindowField = (packet: Uint8Array): number => readUint16(packet, headerLength(packet) + 14);

export const hasValidTcpChecksum = (packet: Uint8Array): boolean => {
  const tcpStart = headerLength(packet);
  const end = readUint16(packet, 2);
  const pseudoHeader = onesComplementSum(packet, 12, 20) + PROTOCOL_TCP + (end - tcpStart);
  return onesComplementSum(packet, tcpStart, end, pseudoHeader) === 0xffff;
};

/** The kinds of a TCP segment's options, without padding: 2 for MSS, 3 for window scale, 8 for timestamps. */
export const tcpOptionKinds = (packet: Uint8Array): number[] => {
  const tcpStart = headerLength(packet);
  const end = tcpStart + tcpHeaderLength(packet);
  const kinds: number[] = [];

  for (let offset = tcpStart + 20; offset < end && packet[offset] !== TCP_OPTION_END; ) {
    const kind = packet[offset] ?? TCP_OPTION_END;

    if (kind === TCP_OPTION_NOP) {
      offset += 1;
      continue;
    }

    kinds.push(kind);
    offset += Math.max(packet[offset + 1] ?? 0, 2);
  }

  return kinds;
};

/** Splits an IPv4 packet with a 20-byte header in two fragments; `firstPayloadBytes` must be a multiple of 8. */
export const fragmentIpv4 = (packet: Uint8Array, firstPayloadBytes: number): [Uint8Array, Uint8Array] => {
  const payload = packet.subarray(IPV4_HEADER_BYTES, readUint16(packet, 2));

  const fragment = (part: Uint8Array, offset: number, isLast: boolean): Uint8Array => {
    const bytes = new Uint8Array(IPV4_HEADER_BYTES + part.byteLength);
    const view = new DataView(bytes.buffer);
    bytes.set(packet.subarray(0, IPV4_HEADER_BYTES));
    bytes.set(part, IPV4_HEADER_BYTES);
    view.setUint16(2, bytes.byteLength);
    view.setUint16(6, (isLast ? 0 : FLAG_MORE_FRAGMENTS) | (offset / FRAGMENT_OFFSET_UNIT));
    view.setUint16(10, 0);
    view.setUint16(10, ~onesComplementSum(bytes, 0, IPV4_HEADER_BYTES) & 0xffff);
    return bytes;
  };

  return [fragment(payload.subarray(0, firstPayloadBytes), 0, false), fragment(payload.subarray(firstPayloadBytes), firstPayloadBytes, true)];
};
