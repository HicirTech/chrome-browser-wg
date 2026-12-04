/** ChaCha20-Poly1305 (RFC 8439) from chacha20poly1305.c, compiled to WebAssembly by
 *  scripts/build-chacha20poly1305-wasm.ts: @noble/ciphers' JavaScript took 40% of the host's CPU time in a download. */

import { readFileSync } from "node:fs";

import wasmFile from "./chacha20poly1305.wasm" with { type: "file" };

const KEY_LENGTH = 32;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const WASM_PAGE_SIZE = 65_536;

interface AeadExports {
  readonly memory: WebAssembly.Memory;
  readonly __heap_base: WebAssembly.Global;
  readonly seal: (key: number, nonce: number, aad: number, aadLength: number, data: number, length: number) => void;
  readonly open: (key: number, nonce: number, aad: number, aadLength: number, data: number, length: number) => number;
}

// readFileSync also reads the copy `bun build --compile` embeds in the host.
const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmFile)), {})
  .exports as unknown as AeadExports;

// The memory above __heap_base is this module's: the key, the nonce, the associated data, then the message.
const KEY_AT: number = wasm.__heap_base.value;
const NONCE_AT = KEY_AT + KEY_LENGTH;
const AAD_AT = NONCE_AT + NONCE_LENGTH;

let memory = new Uint8Array(wasm.memory.buffer);

/** Copies the inputs into the module's memory, which grows to fit, and returns where the message starts. */
const place = (key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, message: Uint8Array, room: number): number => {
  if (key.byteLength !== KEY_LENGTH || nonce.byteLength !== NONCE_LENGTH) {
    throw new RangeError(`chacha20poly1305 takes a ${KEY_LENGTH}-byte key and a ${NONCE_LENGTH}-byte nonce`);
  }

  const messageAt = AAD_AT + aad.byteLength;
  const missing = messageAt + room - memory.byteLength;

  if (missing > 0) {
    wasm.memory.grow(Math.ceil(missing / WASM_PAGE_SIZE));
    memory = new Uint8Array(wasm.memory.buffer);
  }

  memory.set(key, KEY_AT);
  memory.set(nonce, NONCE_AT);
  memory.set(aad, AAD_AT);
  memory.set(message, messageAt);
  return messageAt;
};

/** The ciphertext followed by the tag. */
export const chacha20poly1305Seal = (
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Uint8Array => {
  const sealedLength = plaintext.byteLength + TAG_LENGTH;
  const messageAt = place(key, nonce, aad, plaintext, sealedLength);
  wasm.seal(KEY_AT, NONCE_AT, AAD_AT, aad.byteLength, messageAt, plaintext.byteLength);
  return memory.slice(messageAt, messageAt + sealedLength);
};

/** null when the ciphertext does not authenticate. */
export const chacha20poly1305Open = (
  key: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
  aad: Uint8Array,
): Uint8Array | null => {
  const plaintextLength = sealed.byteLength - TAG_LENGTH;

  if (plaintextLength < 0) {
    return null;
  }

  const messageAt = place(key, nonce, aad, sealed, sealed.byteLength);
  const authentic = wasm.open(KEY_AT, NONCE_AT, AAD_AT, aad.byteLength, messageAt, plaintextLength) === 1;
  return authentic ? memory.slice(messageAt, messageAt + plaintextLength) : null;
};
