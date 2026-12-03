/** The transport keys of one completed handshake (whitepaper section 5.4.6): sealing with an increasing counter,
 *  opening with replay protection. */

import { MAX_COUNTER, PADDING_MULTIPLE, TRANSPORT_HEADER_LENGTH } from "./constants";
import { aeadOpen, aeadSeal, EMPTY } from "./crypto";
import type { SessionKeys } from "./handshake";
import { allocateTransport, transportCounterOf } from "./messages";
import { createReplayWindow } from "./replay-window";

export interface Session {
  readonly localIndex: number;
  /** Monotonic time the handshake completed. */
  readonly createdAtMs: number;
  /** A transport message for `plaintext`, or null once the counter is exhausted. */
  readonly seal: (plaintext: Uint8Array) => Uint8Array | null;
  /** The plaintext of a transport message, or null when it is forged, replayed or too old. */
  readonly open: (message: Uint8Array) => Uint8Array | null;
  readonly wipe: () => void;
}

/** Pads to a multiple of 16 bytes without passing the MTU, as the protocol does to blur packet sizes. */
const pad = (plaintext: Uint8Array, mtu: number): Uint8Array => {
  const rounded = Math.ceil(plaintext.byteLength / PADDING_MULTIPLE) * PADDING_MULTIPLE;
  const paddedLength = Math.min(rounded, Math.max(mtu, plaintext.byteLength));

  if (paddedLength === plaintext.byteLength) {
    return plaintext;
  }

  const padded = new Uint8Array(paddedLength);
  padded.set(plaintext);
  return padded;
};

export const createSession = (keys: SessionKeys, localIndex: number, createdAtMs: number, mtu: number): Session => {
  const replayWindow = createReplayWindow();
  let nextCounter = 0;

  const seal = (plaintext: Uint8Array): Uint8Array | null => {
    if (nextCounter >= MAX_COUNTER) {
      return null;
    }

    const counter = nextCounter++;
    const ciphertext = aeadSeal(keys.sendKey, counter, pad(plaintext, mtu), EMPTY);
    const message = allocateTransport(keys.remoteIndex, counter, ciphertext.byteLength);
    message.set(ciphertext, TRANSPORT_HEADER_LENGTH);
    return message;
  };

  const open = (message: Uint8Array): Uint8Array | null => {
    const counter = transportCounterOf(message);

    if (counter >= MAX_COUNTER) {
      return null;
    }

    const plaintext = aeadOpen(keys.receiveKey, counter, message.subarray(TRANSPORT_HEADER_LENGTH), EMPTY);
    return plaintext !== null && replayWindow.accept(counter) ? plaintext : null;
  };

  const wipe = (): void => {
    keys.sendKey.fill(0);
    keys.receiveKey.fill(0);
  };

  return { localIndex, createdAtMs, seal, open, wipe };
};
