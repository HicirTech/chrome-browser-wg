/** Just enough IP header reading to strip WireGuard's padding from a decrypted packet and to apply cryptokey
 *  routing (whitepaper section 2) to its source address. */

const IPV4_MIN_HEADER_BYTES = 20;
const IPV6_HEADER_BYTES = 40;

const ipVersion = (packet: Uint8Array): number => (packet[0] ?? 0) >> 4;

const readUint16 = (packet: Uint8Array, offset: number): number =>
  ((packet[offset] ?? 0) << 8) | (packet[offset + 1] ?? 0);

/** Returns the packet without trailing padding, or null when the plaintext is not a well-formed IP packet. */
export const trimIpPacket = (plaintext: Uint8Array): Uint8Array | null => {
  const version = ipVersion(plaintext);

  if (version === 4 && plaintext.byteLength >= IPV4_MIN_HEADER_BYTES) {
    const totalLength = readUint16(plaintext, 2);
    const isValid = totalLength >= IPV4_MIN_HEADER_BYTES && totalLength <= plaintext.byteLength;
    return isValid ? plaintext.subarray(0, totalLength) : null;
  }

  if (version === 6 && plaintext.byteLength >= IPV6_HEADER_BYTES) {
    const totalLength = IPV6_HEADER_BYTES + readUint16(plaintext, 4);
    return totalLength <= plaintext.byteLength ? plaintext.subarray(0, totalLength) : null;
  }

  return null;
};

/** Source address of a packet that `trimIpPacket` accepted. */
export const sourceAddressOf = (packet: Uint8Array): Uint8Array =>
  ipVersion(packet) === 4 ? packet.subarray(12, 16) : packet.subarray(8, 24);
