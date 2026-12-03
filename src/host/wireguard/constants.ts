/** WireGuard protocol constants, from the whitepaper (https://www.wireguard.com/papers/wireguard.pdf, sections 5
 *  and 6). Lengths are in bytes. */

export const CONSTRUCTION = "Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s";
export const IDENTIFIER = "WireGuard v1 zx2c4 Jason@zx2c4.com";
export const LABEL_MAC1 = "mac1----";
export const LABEL_COOKIE = "cookie--";

export const KEY_LENGTH = 32;
export const MAC_LENGTH = 16;
export const AEAD_TAG_LENGTH = 16;
export const TIMESTAMP_LENGTH = 12;
export const COOKIE_NONCE_LENGTH = 24;

export const MessageType = {
  initiation: 1,
  response: 2,
  cookieReply: 3,
  transportData: 4,
} as const;

export const INITIATION_LENGTH = 148;
export const RESPONSE_LENGTH = 92;
export const COOKIE_REPLY_LENGTH = 64;
export const TRANSPORT_HEADER_LENGTH = 16;
export const TRANSPORT_MIN_LENGTH = TRANSPORT_HEADER_LENGTH + AEAD_TAG_LENGTH;

/** Transport payloads are padded to a multiple of this, up to the MTU. */
export const PADDING_MULTIPLE = 16;

/** The spec rekeys after 2^60 messages and rejects after 2^64 - 2^13 - 1. Counters here are JS numbers, which stay
 *  exact only up to 2^53; no session lives the 180 s it may to get anywhere near that, so this one limit serves both. */
export const MAX_COUNTER = Number.MAX_SAFE_INTEGER;

export const REKEY_AFTER_TIME_MS = 120 * 1000;
export const REJECT_AFTER_TIME_MS = 180 * 1000;
export const REKEY_ATTEMPT_TIME_MS = 90 * 1000;
export const REKEY_TIMEOUT_MS = 5 * 1000;
export const KEEPALIVE_TIMEOUT_MS = 10 * 1000;
export const COOKIE_LIFETIME_MS = 120 * 1000;

/** Up to this much random delay is added to each handshake retransmission. */
export const REKEY_TIMEOUT_JITTER_MS = 333;

/** A receiving initiator renews its session this long before it would be rejected. */
export const REKEY_RECEIVE_AGE_MS = REJECT_AFTER_TIME_MS - KEEPALIVE_TIMEOUT_MS - REKEY_TIMEOUT_MS;

/** Keys of an expired session are wiped after this long without a new handshake. */
export const WIPE_KEYS_AFTER_MS = REJECT_AFTER_TIME_MS * 3;
