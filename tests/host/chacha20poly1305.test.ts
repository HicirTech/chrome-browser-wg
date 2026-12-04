import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { chacha20poly1305Open, chacha20poly1305Seal } from "../../src/host/wireguard/chacha20poly1305";

// Expected values come from RFC 8439 section 2.8.2 and from @noble/ciphers' JavaScript ChaCha20-Poly1305, which the
// WebAssembly build replaced.

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));
const random = (length: number): Uint8Array => new Uint8Array(randomBytes(length));

const KEY_LENGTH = 32;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const BLOCK_LENGTH = 64;
/** Associated data around Poly1305's 16-byte blocks, and the 32-byte hash WireGuard's handshake passes. */
const AAD_LENGTHS = [0, 1, 15, 16, 17, 32];

/** What @noble/ciphers seals, next to what the WebAssembly build seals and opens again. */
const sealBoth = (plaintextLength: number, aadLength: number) => {
  const key = random(KEY_LENGTH);
  const nonce = random(NONCE_LENGTH);
  const plaintext = random(plaintextLength);
  const aad = random(aadLength);
  const sealed = chacha20poly1305Seal(key, nonce, plaintext, aad);
  const opened = chacha20poly1305Open(key, nonce, sealed, aad);

  return {
    actual: { plaintextLength, aadLength, sealed: hex(sealed), opened: opened === null ? null : hex(opened) },
    expected: {
      plaintextLength,
      aadLength,
      sealed: hex(chacha20poly1305(key, nonce, aad).encrypt(plaintext)),
      opened: hex(plaintext),
    },
  };
};

describe("chacha20poly1305", () => {
  test("matches the RFC 8439 section 2.8.2 vector", () => {
    const key = fromHex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const nonce = fromHex("070000004041424344454647");
    const aad = fromHex("50515253c0c1c2c3c4c5c6c7");
    const plaintext = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, " +
        "sunscreen would be it.",
    );
    const sealed =
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b" +
      "1a71de0a9e060b2905d6a5b67ecd3b3692ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
      "3ff4def08e4b7a9de576d26586cec64b6116" +
      "1ae10b594f09e26a7e902ecbd0600691";

    expect(hex(chacha20poly1305Seal(key, nonce, plaintext, aad))).toBe(sealed);
    expect(chacha20poly1305Open(key, nonce, fromHex(sealed), aad)).toEqual(plaintext);
  });

  test("seals as @noble/ciphers does, and opens what it sealed, at every length up to five blocks", () => {
    for (let plaintextLength = 0; plaintextLength <= 5 * BLOCK_LENGTH; plaintextLength += 1) {
      for (const aadLength of AAD_LENGTHS) {
        const { actual, expected } = sealBoth(plaintextLength, aadLength);
        expect(actual).toEqual(expected);
      }
    }
  });

  test.each([1420, 1436, 65_536 + 7, 300_000])(
    "seals and opens %p bytes, more than its memory first holds among them",
    (plaintextLength) => {
      for (const aadLength of AAD_LENGTHS) {
        const { actual, expected } = sealBoth(plaintextLength, aadLength);
        expect(actual).toEqual(expected);
      }
    },
  );

  test("refuses a sealed message with any bit changed, or with another nonce, key or associated data", () => {
    const key = random(KEY_LENGTH);
    const nonce = random(NONCE_LENGTH);
    const aad = random(32);
    const sealed = chacha20poly1305Seal(key, nonce, random(40), aad);

    for (let bit = 0; bit < sealed.byteLength * 8; bit += 1) {
      const tampered = sealed.slice();
      tampered[bit >> 3] = (tampered[bit >> 3] ?? 0) ^ (1 << (bit & 7));
      expect({ bit, opened: chacha20poly1305Open(key, nonce, tampered, aad) }).toEqual({ bit, opened: null });
    }

    const otherAad = aad.slice();
    otherAad[31] = (otherAad[31] ?? 0) ^ 0x80;

    expect(chacha20poly1305Open(key, random(NONCE_LENGTH), sealed, aad)).toBeNull();
    expect(chacha20poly1305Open(random(KEY_LENGTH), nonce, sealed, aad)).toBeNull();
    expect(chacha20poly1305Open(key, nonce, sealed, otherAad)).toBeNull();
    expect(chacha20poly1305Open(key, nonce, sealed, aad)).not.toBeNull();
  });

  test("refuses a message shorter than its tag", () => {
    const key = random(KEY_LENGTH);
    const nonce = random(NONCE_LENGTH);
    const sealed = chacha20poly1305Seal(key, nonce, new Uint8Array(0), new Uint8Array(0));

    expect(sealed.byteLength).toBe(TAG_LENGTH);
    expect(chacha20poly1305Open(key, nonce, sealed, new Uint8Array(0))).toEqual(new Uint8Array(0));
    expect(chacha20poly1305Open(key, nonce, sealed.subarray(1), new Uint8Array(0))).toBeNull();
  });

  test("throws for a key or nonce of the wrong length", () => {
    const message = random(40);
    const aad = new Uint8Array(0);

    expect(() => chacha20poly1305Seal(random(KEY_LENGTH - 1), random(NONCE_LENGTH), message, aad)).toThrow(RangeError);
    expect(() => chacha20poly1305Open(random(KEY_LENGTH), random(NONCE_LENGTH + 1), message, aad)).toThrow(RangeError);
  });
});
