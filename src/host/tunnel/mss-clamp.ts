/** Lowers the MSS option of TCP SYN segments so neither end sends segments that no longer fit the tunnel once
 *  WireGuard adds its overhead: lwIP and remote servers both assume a 1500-byte path otherwise. */

const PROTOCOL_TCP = 6;
const IPV4_MIN_HEADER_BYTES = 20;
const TCP_MIN_HEADER_BYTES = 20;
const TCP_FLAG_SYN = 0x02;
const TCP_OPTION_END = 0;
const TCP_OPTION_NOP = 1;
const TCP_OPTION_MSS = 2;
const TCP_OPTION_MSS_BYTES = 4;

/** The largest TCP payload that fits an IPv4 packet of `mtu` bytes without IP or TCP options. */
export const mssForMtu = (mtu: number): number => mtu - IPV4_MIN_HEADER_BYTES - TCP_MIN_HEADER_BYTES;

const readUint16 = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);

const writeUint16 = (bytes: Uint8Array, offset: number, value: number): void => {
  bytes[offset] = value >> 8;
  bytes[offset + 1] = value & 0xff;
};

/** One's-complement sum over the IPv4 pseudo-header and the TCP segment, with the checksum field as stored. */
const tcpChecksum = (packet: Uint8Array, tcpOffset: number, tcpLength: number): number => {
  let sum = PROTOCOL_TCP + tcpLength;

  for (let offset = 12; offset < 20; offset += 2) {
    sum += readUint16(packet, offset);
  }

  for (let offset = 0; offset < tcpLength; offset += 2) {
    const high = packet[tcpOffset + offset] ?? 0;
    const low = offset + 1 < tcpLength ? (packet[tcpOffset + offset + 1] ?? 0) : 0;
    sum += (high << 8) | low;
  }

  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }

  return ~sum & 0xffff;
};

/** Byte offset of the MSS option's value in an IPv4 TCP SYN, or null for any other packet. */
const mssValueOffset = (packet: Uint8Array): number | null => {
  const ihl = ((packet[0] ?? 0) & 0x0f) * 4;
  const isFirstFragment = (readUint16(packet, 6) & 0x1fff) === 0;
  const isIpv4Tcp = (packet[0] ?? 0) >> 4 === 4 && packet[9] === PROTOCOL_TCP && isFirstFragment;

  if (!isIpv4Tcp || packet.byteLength < ihl + TCP_MIN_HEADER_BYTES) {
    return null;
  }

  if (((packet[ihl + 13] ?? 0) & TCP_FLAG_SYN) === 0) {
    return null;
  }

  const optionsEnd = Math.min(ihl + ((packet[ihl + 12] ?? 0) >> 4) * 4, packet.byteLength);
  let offset = ihl + TCP_MIN_HEADER_BYTES;

  while (offset < optionsEnd && packet[offset] !== TCP_OPTION_END) {
    if (packet[offset] === TCP_OPTION_NOP) {
      offset += 1;
      continue;
    }

    const length = packet[offset + 1] ?? 0;

    if (length < 2 || offset + length > optionsEnd) {
      return null;
    }

    if (packet[offset] === TCP_OPTION_MSS && length === TCP_OPTION_MSS_BYTES) {
      return offset + 2;
    }

    offset += length;
  }

  return null;
};

/** Clamps the MSS option of an IPv4 TCP SYN in place and fixes the TCP checksum; other packets are untouched. */
export const clampMssInPlace = (packet: Uint8Array, maxMss: number): void => {
  const valueOffset = mssValueOffset(packet);

  if (valueOffset === null || readUint16(packet, valueOffset) <= maxMss) {
    return;
  }

  const ihl = ((packet[0] ?? 0) & 0x0f) * 4;
  const tcpLength = readUint16(packet, 2) - ihl;
  writeUint16(packet, valueOffset, maxMss);
  writeUint16(packet, ihl + 16, 0);
  writeUint16(packet, ihl + 16, tcpChecksum(packet, ihl, tcpLength));
};
