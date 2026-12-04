/** WireGuard's primitives (whitepaper section 5.4): BLAKE2s hashes and MACs, HKDF over HMAC-BLAKE2s, ChaCha20-
 *  Poly1305 with counter nonces, XChaCha20-Poly1305 for cookies, X25519 and TAI64N timestamps. Bun has no BLAKE2s
 *  or ChaCha20-Poly1305: ChaCha20-Poly1305, which every packet takes, is our own WebAssembly build, the rest comes
 *  from @noble; X25519 is Bun's own. */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2s } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from "node:crypto";

import { chacha20poly1305Open, chacha20poly1305Seal } from "./chacha20poly1305";
import { MAC_LENGTH, TIMESTAMP_LENGTH } from "./constants";

export const EMPTY = new Uint8Array(0);

const AEAD_NONCE_LENGTH = 12;

/** DER headers that wrap a raw 32-byte X25519 key into the PKCS#8 and SPKI forms node:crypto imports (RFC 8410). */
const PKCS8_X25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);
const SPKI_X25519_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);

/** TAI64 label of the Unix epoch, as the kernel and wireguard-go write it. */
const TAI64_UNIX_EPOCH = 2n ** 62n + 10n;

/** wireguard-go clears these nanosecond bits so a timestamp does not expose a fine-grained clock. */
const NANOSECOND_WHITENER_MASK = 0xffffff;

const encoder = new TextEncoder();

export const utf8 = (text: string): Uint8Array => encoder.encode(text);

export const concatBytes = (...parts: readonly Uint8Array[]): Uint8Array => {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;

  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }

  return joined;
};

export const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

export const hash = (...parts: readonly Uint8Array[]): Uint8Array => blake2s(concatBytes(...parts));

export const mac = (key: Uint8Array, data: Uint8Array): Uint8Array => blake2s(data, { key, dkLen: MAC_LENGTH });

const hmacBlake2s = (key: Uint8Array, data: Uint8Array): Uint8Array => hmac(blake2s, key, data);

/** HKDF output n as the whitepaper writes it: τn = HMAC(τ0, τ(n-1) ‖ n), with τ0 = HMAC(key, input). */
const expand = (prk: Uint8Array, previous: Uint8Array, step: number): Uint8Array =>
  hmacBlake2s(prk, concatBytes(previous, Uint8Array.of(step)));

export const kdf1 = (chainingKey: Uint8Array, input: Uint8Array): Uint8Array =>
  expand(hmacBlake2s(chainingKey, input), EMPTY, 1);

export const kdf2 = (chainingKey: Uint8Array, input: Uint8Array): [Uint8Array, Uint8Array] => {
  const prk = hmacBlake2s(chainingKey, input);
  const first = expand(prk, EMPTY, 1);
  return [first, expand(prk, first, 2)];
};

export const kdf3 = (chainingKey: Uint8Array, input: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] => {
  const prk = hmacBlake2s(chainingKey, input);
  const first = expand(prk, EMPTY, 1);
  const second = expand(prk, first, 2);
  return [first, second, expand(prk, second, 3)];
};

// One nonce for every call: chacha20poly1305Seal and chacha20poly1305Open copy it before they return, and allocating
// it took about as long per packet as the copies of the packet itself.
const counterNonceBytes = new Uint8Array(AEAD_NONCE_LENGTH);
const counterNonceView = new DataView(counterNonceBytes.buffer);

/** 32 zero bits followed by the counter as a 64-bit little-endian integer. */
const counterNonce = (counter: number): Uint8Array => {
  counterNonceView.setUint32(4, counter >>> 0, true);
  counterNonceView.setUint32(8, Math.floor(counter / 2 ** 32), true);
  return counterNonceBytes;
};

export const aeadSeal = (key: Uint8Array, counter: number, plaintext: Uint8Array, aad: Uint8Array): Uint8Array =>
  chacha20poly1305Seal(key, counterNonce(counter), plaintext, aad);

/** null when the ciphertext does not authenticate. */
export const aeadOpen = (
  key: Uint8Array,
  counter: number,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Uint8Array | null => chacha20poly1305Open(key, counterNonce(counter), ciphertext, aad);

/** null when the ciphertext does not authenticate. */
export const xaeadOpen = (
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Uint8Array | null => {
  try {
    return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } catch {
    return null;
  }
};

const privateKeyObject = (raw: Uint8Array): KeyObject =>
  createPrivateKey({ key: Buffer.from(concatBytes(PKCS8_X25519_PREFIX, raw)), format: "der", type: "pkcs8" });

const publicKeyObject = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: Buffer.from(concatBytes(SPKI_X25519_PREFIX, raw)), format: "der", type: "spki" });

/** X25519. Throws for a low-order public key, whose all-zero result the protocol forbids. */
export const dh = (privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array => {
  const shared = new Uint8Array(
    diffieHellman({ privateKey: privateKeyObject(privateKey), publicKey: publicKeyObject(publicKey) }),
  );

  if (shared.every((byte) => byte === 0)) {
    throw new Error("x25519: all-zero shared secret");
  }

  return shared;
};

export const publicKeyOf = (privateKey: Uint8Array): Uint8Array => {
  const spki = createPublicKey(privateKeyObject(privateKey)).export({ format: "der", type: "spki" });
  return new Uint8Array(spki.subarray(SPKI_X25519_PREFIX.byteLength));
};

export const generatePrivateKey = (): Uint8Array => {
  const pkcs8 = generateKeyPairSync("x25519").privateKey.export({ format: "der", type: "pkcs8" });
  return new Uint8Array(pkcs8.subarray(PKCS8_X25519_PREFIX.byteLength));
};

export const tai64n = (wallClockMs: number): Uint8Array => {
  const stamp = new Uint8Array(TIMESTAMP_LENGTH);
  const view = new DataView(stamp.buffer);
  const seconds = Math.floor(wallClockMs / 1000);
  const nanoseconds = Math.round((wallClockMs - seconds * 1000) * 1_000_000);
  view.setBigUint64(0, TAI64_UNIX_EPOCH + BigInt(seconds), false);
  view.setUint32(8, (nanoseconds & ~NANOSECOND_WHITENER_MASK) >>> 0, false);
  return stamp;
};
