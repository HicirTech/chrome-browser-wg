/** The initiator's half of the Noise_IKpsk2 handshake (whitepaper sections 5.4.2 to 5.4.7). This client never
 *  answers handshakes: a road-warrior client always initiates, and its server waits for it. */

import { CONSTRUCTION, IDENTIFIER, KEY_LENGTH, LABEL_COOKIE, LABEL_MAC1 } from "./constants";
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
  tai64n,
  utf8,
  xaeadOpen,
} from "./crypto";
import {
  decodeCookieReply,
  decodeResponse,
  encodeInitiation,
  INITIATION_MAC1_OFFSET,
  INITIATION_MAC2_OFFSET,
  RESPONSE_MAC1_OFFSET,
  RESPONSE_MAC2_OFFSET,
} from "./messages";

const INITIAL_CHAINING_KEY = hash(utf8(CONSTRUCTION));
const INITIAL_HASH = hash(INITIAL_CHAINING_KEY, utf8(IDENTIFIER));

/** What every handshake with one server reuses. */
export interface HandshakeKeys {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly peerPublicKey: Uint8Array;
  /** All zero when the config has no preshared key, as the protocol specifies. */
  readonly presharedKey: Uint8Array;
  readonly staticShared: Uint8Array;
  readonly initialHash: Uint8Array;
  readonly peerMac1Key: Uint8Array;
  readonly ownMac1Key: Uint8Array;
  readonly peerCookieKey: Uint8Array;
}

/** What an initiation leaves behind for its response. */
export interface PendingHandshake {
  readonly localIndex: number;
  readonly ephemeralPrivateKey: Uint8Array;
  readonly chainingKey: Uint8Array;
  readonly hash: Uint8Array;
  /** The initiation's mac1, which a cookie reply to it uses as associated data. */
  readonly mac1: Uint8Array;
}

export interface SessionKeys {
  readonly sendKey: Uint8Array;
  readonly receiveKey: Uint8Array;
  readonly remoteIndex: number;
}

export const deriveHandshakeKeys = (
  privateKey: Uint8Array,
  peerPublicKey: Uint8Array,
  presharedKey: Uint8Array | null,
): HandshakeKeys => {
  const publicKey = publicKeyOf(privateKey);

  return {
    privateKey,
    publicKey,
    peerPublicKey,
    presharedKey: presharedKey ?? new Uint8Array(KEY_LENGTH),
    staticShared: dh(privateKey, peerPublicKey),
    initialHash: hash(INITIAL_HASH, peerPublicKey),
    peerMac1Key: hash(utf8(LABEL_MAC1), peerPublicKey),
    ownMac1Key: hash(utf8(LABEL_MAC1), publicKey),
    peerCookieKey: hash(utf8(LABEL_COOKIE), peerPublicKey),
  };
};

/** `cookie` is the server's latest cookie while it is fresh; it adds mac2, which a server under load demands. */
export const createInitiation = (
  keys: HandshakeKeys,
  localIndex: number,
  wallClockMs: number,
  cookie: Uint8Array | null,
): { message: Uint8Array; pending: PendingHandshake } => {
  const ephemeralPrivateKey = generatePrivateKey();
  const ephemeral = publicKeyOf(ephemeralPrivateKey);

  const chainingKey1 = kdf1(INITIAL_CHAINING_KEY, ephemeral);
  const hash1 = hash(keys.initialHash, ephemeral);
  const [chainingKey2, staticKey] = kdf2(chainingKey1, dh(ephemeralPrivateKey, keys.peerPublicKey));
  const encryptedStatic = aeadSeal(staticKey, 0, keys.publicKey, hash1);
  const hash2 = hash(hash1, encryptedStatic);
  const [chainingKey3, timestampKey] = kdf2(chainingKey2, keys.staticShared);
  const encryptedTimestamp = aeadSeal(timestampKey, 0, tai64n(wallClockMs), hash2);
  const hash3 = hash(hash2, encryptedTimestamp);

  const message = encodeInitiation({ senderIndex: localIndex, ephemeral, encryptedStatic, encryptedTimestamp });
  const mac1 = mac(keys.peerMac1Key, message.subarray(0, INITIATION_MAC1_OFFSET));
  message.set(mac1, INITIATION_MAC1_OFFSET);

  if (cookie !== null) {
    message.set(mac(cookie, message.subarray(0, INITIATION_MAC2_OFFSET)), INITIATION_MAC2_OFFSET);
  }

  return { message, pending: { localIndex, ephemeralPrivateKey, chainingKey: chainingKey3, hash: hash3, mac1 } };
};

/** Completes the handshake from a response of the right length and index; null when it does not authenticate.
 *  Throws for a low-order ephemeral key. */
export const consumeResponse = (
  keys: HandshakeKeys,
  pending: PendingHandshake,
  message: Uint8Array,
): SessionKeys | null => {
  const expectedMac1 = mac(keys.ownMac1Key, message.subarray(0, RESPONSE_MAC1_OFFSET));

  if (!bytesEqual(expectedMac1, message.subarray(RESPONSE_MAC1_OFFSET, RESPONSE_MAC2_OFFSET))) {
    return null;
  }

  const response = decodeResponse(message);
  const chainingKey1 = kdf1(pending.chainingKey, response.ephemeral);
  const hash1 = hash(pending.hash, response.ephemeral);
  const chainingKey2 = kdf1(chainingKey1, dh(pending.ephemeralPrivateKey, response.ephemeral));
  const chainingKey3 = kdf1(chainingKey2, dh(keys.privateKey, response.ephemeral));
  const [chainingKey4, tau, emptyKey] = kdf3(chainingKey3, keys.presharedKey);
  const hash2 = hash(hash1, tau);

  if (aeadOpen(emptyKey, 0, response.encryptedNothing, hash2) === null) {
    return null;
  }

  const [sendKey, receiveKey] = kdf2(chainingKey4, EMPTY);
  return { sendKey, receiveKey, remoteIndex: response.senderIndex };
};

/** The cookie from a cookie reply to `pending`, or null when the reply does not authenticate. */
export const openCookieReply = (
  keys: HandshakeKeys,
  pending: PendingHandshake,
  message: Uint8Array,
): Uint8Array | null => {
  const reply = decodeCookieReply(message);
  return xaeadOpen(keys.peerCookieKey, reply.nonce, reply.encryptedCookie, pending.mac1);
};
