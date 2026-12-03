import { describe, expect, test } from "bun:test";

import { createMessageDecoder, encodeMessage, MAX_INBOUND_MESSAGE_BYTES } from "../../src/host/native-messaging";

const frame = (body: Uint8Array): Uint8Array => {
  const bytes = new Uint8Array(4 + body.byteLength);
  new DataView(bytes.buffer).setUint32(0, body.byteLength, true);
  bytes.set(body, 4);
  return bytes;
};

describe("encodeMessage", () => {
  test("prefixes the UTF-8 JSON with its byte length, little-endian", () => {
    const encoded = encodeMessage({ text: "隧道" });
    const body = new TextEncoder().encode('{"text":"隧道"}');

    expect(encoded).toEqual(frame(body));
  });
});

describe("createMessageDecoder", () => {
  test("reassembles a message split across chunks and splits chunks holding several", () => {
    const decoder = createMessageDecoder();
    const stream = new Uint8Array([...encodeMessage({ id: 1 }), ...encodeMessage({ id: 2 }), ...encodeMessage({ id: 3 })]);

    const first = decoder.push(stream.subarray(0, 6));
    const rest = decoder.push(stream.subarray(6));

    expect(first).toEqual([]);
    expect(rest).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  test("accepts a frame at the size limit and refuses one byte more", () => {
    const atLimit = new Uint8Array(4);
    new DataView(atLimit.buffer).setUint32(0, MAX_INBOUND_MESSAGE_BYTES, true);
    const overLimit = new Uint8Array(4);
    new DataView(overLimit.buffer).setUint32(0, MAX_INBOUND_MESSAGE_BYTES + 1, true);

    expect(createMessageDecoder().push(atLimit)).toEqual([]);
    expect(() => createMessageDecoder().push(overLimit)).toThrow("exceeds the inbound limit");
  });

  test("throws on a body that is not JSON", () => {
    expect(() => createMessageDecoder().push(frame(new TextEncoder().encode("{oops")))).toThrow();
  });
});
