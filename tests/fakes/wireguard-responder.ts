/** The server half of the WireGuard handshake, for tests: written from the whitepaper (section 5.4) next to the client
 *  code it checks. Transport sessions reuse the client's Session with the keys swapped. */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

import { CONSTRUCTION, IDENTIFIER, KEY_LENGTH, LABEL_COOKIE, LABEL_MAC1, MessageType } from "../../src/host/wireguard/constants";
import {
  aeadOpen,
  aeadSeal,
  bytesEqual,
  dh,
  EMPTY,
  generatePrivateKey,
  hash,
  kdf1,
  kdf2,
  kdf3,
  mac,
  publicKeyOf,
  utf8,
} from "../../src/host/wireguard/crypto";
import { createSession, type Session } from "../../src/host/wireguard/session";

const INITIATION_BYTES = 148;
const RESPONSE_BYTES = 92;
const COOKIE_REPLY_BYTES = 64;
const DEFAULT_MTU = 1420;

const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export interface AcceptedInitiation {
  readonly initiatorIndex: number;
  readonly initiatorPublicKey: Uint8Array;
  readonly timestamp: Uint8Array;
  readonly response: Uint8Array;
  readonly session: Session;
}

export interface FakeResponder {
  readonly publicKey: Uint8Array;
  /** Checks an initiation and answers it; null when it does not authenticate. */
  readonly accept: (initiation: Uint8Array, nowMs: number) => AcceptedInitiation | null;
  readonly cookieReply: (initiation: Uint8Array, cookie: Uint8Array) => Uint8Array;
  readonly hasValidMac2: (initiation: Uint8Array, cookie: Uint8Array) => boolean;
}

export const createFakeResponder = (options: { presharedKey?: Uint8Array } = {}): FakeResponder => {
  const privateKey = generatePrivateKey();
  const publicKey = publicKeyOf(privateKey);
  const presharedKey = options.presharedKey ?? new Uint8Array(KEY_LENGTH);
  let nextIndex = 1000;

  const accept = (initiation: Uint8Array, nowMs: number): AcceptedInitiation | null => {
    const expectedMac1 = mac(hash(utf8(LABEL_MAC1), publicKey), initiation.subarray(0, 116));

    if (initiation.byteLength !== INITIATION_BYTES || initiation[0] !== MessageType.initiation || !bytesEqual(expectedMac1, initiation.subarray(116, 132))) {
      return null;
    }

    const initiatorIndex = view(initiation).getUint32(4, true);
    const ephemeral = initiation.subarray(8, 40);
    let chainingKey = hash(utf8(CONSTRUCTION));
    let transcript = hash(hash(chainingKey, utf8(IDENTIFIER)), publicKey);
    let key: Uint8Array;

    chainingKey = kdf1(chainingKey, ephemeral);
    transcript = hash(transcript, ephemeral);
    [chainingKey, key] = kdf2(chainingKey, dh(privateKey, ephemeral));
    const initiatorPublicKey = aeadOpen(key, 0, initiation.subarray(40, 88), transcript);

    if (initiatorPublicKey === null) {
      return null;
    }

    transcript = hash(transcript, initiation.subarray(40, 88));
    [chainingKey, key] = kdf2(chainingKey, dh(privateKey, initiatorPublicKey));
    const timestamp = aeadOpen(key, 0, initiation.subarray(88, 116), transcript);

    if (timestamp === null) {
      return null;
    }

    transcript = hash(transcript, initiation.subarray(88, 116));

    const ephemeralPrivateKey = generatePrivateKey();
    const responderEphemeral = publicKeyOf(ephemeralPrivateKey);
    let tau: Uint8Array;
    chainingKey = kdf1(chainingKey, responderEphemeral);
    transcript = hash(transcript, responderEphemeral);
    chainingKey = kdf1(chainingKey, dh(ephemeralPrivateKey, ephemeral));
    chainingKey = kdf1(chainingKey, dh(ephemeralPrivateKey, initiatorPublicKey));
    [chainingKey, tau, key] = kdf3(chainingKey, presharedKey);
    transcript = hash(transcript, tau);
    const encryptedNothing = aeadSeal(key, 0, EMPTY, transcript);

    const responderIndex = nextIndex++;
    const response = new Uint8Array(RESPONSE_BYTES);
    response[0] = MessageType.response;
    view(response).setUint32(4, responderIndex, true);
    view(response).setUint32(8, initiatorIndex, true);
    response.set(responderEphemeral, 12);
    response.set(encryptedNothing, 44);
    response.set(mac(hash(utf8(LABEL_MAC1), initiatorPublicKey), response.subarray(0, 60)), 60);

    // The initiator sends with the first key; the responder receives with it.
    const [receiveKey, sendKey] = kdf2(chainingKey, EMPTY);
    const session = createSession({ sendKey, receiveKey, remoteIndex: initiatorIndex }, responderIndex, nowMs, DEFAULT_MTU);
    return { initiatorIndex, initiatorPublicKey, timestamp, response, session };
  };

  const cookieReply = (initiation: Uint8Array, cookie: Uint8Array): Uint8Array => {
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const cookieKey = hash(utf8(LABEL_COOKIE), publicKey);
    const encryptedCookie = xchacha20poly1305(cookieKey, nonce, initiation.subarray(116, 132)).encrypt(cookie);
    const reply = new Uint8Array(COOKIE_REPLY_BYTES);
    reply[0] = MessageType.cookieReply;
    view(reply).setUint32(4, view(initiation).getUint32(4, true), true);
    reply.set(nonce, 8);
    reply.set(encryptedCookie, 32);
    return reply;
  };

  const hasValidMac2 = (initiation: Uint8Array, cookie: Uint8Array): boolean =>
    bytesEqual(mac(cookie, initiation.subarray(0, 132)), initiation.subarray(132, 148));

  return { publicKey, accept, cookieReply, hasValidMac2 };
};
