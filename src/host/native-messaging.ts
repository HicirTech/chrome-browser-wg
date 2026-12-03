/** Chrome's native messaging framing: each message is UTF-8 JSON preceded by its byte length as a 32-bit
 *  little-endian integer (https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging). */

const LENGTH_PREFIX_BYTES = 4;

/** Chrome rejects larger messages from a host. */
export const MAX_OUTBOUND_MESSAGE_BYTES = 1024 * 1024;

/** Requests are small (the largest is a config file); anything bigger is a broken or hostile stream. */
export const MAX_INBOUND_MESSAGE_BYTES = 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const encodeMessage = (message: unknown): Uint8Array => {
  const body = encoder.encode(JSON.stringify(message));

  if (body.byteLength > MAX_OUTBOUND_MESSAGE_BYTES) {
    throw new Error(`native messaging: message of ${body.byteLength} bytes exceeds the outbound limit`);
  }

  const frame = new Uint8Array(LENGTH_PREFIX_BYTES + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, LENGTH_PREFIX_BYTES);
  return frame;
};

export interface MessageDecoder {
  /** Adds a chunk of the input stream and returns every message it completed. Throws on an oversized frame or
   *  a body that is not UTF-8 JSON; the stream cannot be resynchronised after that. */
  readonly push: (chunk: Uint8Array) => unknown[];
}

export const createMessageDecoder = (): MessageDecoder => {
  let pending = new Uint8Array(0);

  const append = (chunk: Uint8Array): void => {
    const joined = new Uint8Array(pending.byteLength + chunk.byteLength);
    joined.set(pending);
    joined.set(chunk, pending.byteLength);
    pending = joined;
  };

  const push = (chunk: Uint8Array): unknown[] => {
    append(chunk);
    const messages: unknown[] = [];

    while (pending.byteLength >= LENGTH_PREFIX_BYTES) {
      const length = new DataView(pending.buffer, pending.byteOffset).getUint32(0, true);

      if (length > MAX_INBOUND_MESSAGE_BYTES) {
        throw new Error(`native messaging: frame of ${length} bytes exceeds the inbound limit`);
      }

      if (pending.byteLength < LENGTH_PREFIX_BYTES + length) {
        break;
      }

      const body = pending.subarray(LENGTH_PREFIX_BYTES, LENGTH_PREFIX_BYTES + length);
      messages.push(JSON.parse(decoder.decode(body)));
      pending = pending.subarray(LENGTH_PREFIX_BYTES + length);
    }

    return messages;
  };

  return { push };
};
