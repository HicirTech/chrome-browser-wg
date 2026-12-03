/** Minimal IPv4 packets for tests. Only the fields the code under test reads are meaningful. */

export interface Ipv4PacketFields {
  readonly source: readonly [number, number, number, number];
  readonly destination: readonly [number, number, number, number];
  readonly protocol: number;
  readonly payload: Uint8Array;
}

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
