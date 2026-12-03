import { describe, expect, test } from "bun:test";

import { CONSTRUCTION, IDENTIFIER } from "../../src/host/wireguard/constants";
import { aeadOpen, aeadSeal, dh, hash, kdf1, kdf2, kdf3, mac, publicKeyOf, tai64n, utf8 } from "../../src/host/wireguard/crypto";

// Expected values come from other implementations: OpenSSL (through Node) for BLAKE2s, HMAC-BLAKE2s and
// ChaCha20-Poly1305, Python's hashlib for keyed BLAKE2s, and RFC 7748 section 6.1 for X25519.

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

describe("hash", () => {
  test("derives the protocol's initial chaining key and hash", () => {
    const chainingKey = hash(utf8(CONSTRUCTION));

    expect(hex(chainingKey)).toBe("60e26daef327efc02ec335e2a025d2d016eb4206f87277f52d38d1988b78cd36");
    expect(hex(hash(chainingKey, utf8(IDENTIFIER)))).toBe("2211b361081ac566691243db458ad5322d9c6c662293e8b70ee19c65ba079ef3");
  });
});

describe("mac", () => {
  test("is keyed BLAKE2s with a 16-byte output", () => {
    const key = new Uint8Array(32).fill(0x33);

    expect(hex(mac(key, utf8("wg-split mac input")))).toBe("9d3ec7709dc1de5f879f1ec630f8106c");
  });
});

describe("kdf", () => {
  const chainingKey = new Uint8Array(32).fill(0x11);
  const input = utf8("wg-split kdf input");
  const t1 = "b3e2951f1a841a8461567d4d0f19d94bc7d3f6556a58dfd8204046822993cb76";
  const t2 = "979e3d1d802fae1abd3a7004c55281e7453085ed4bbfafe19d3580f3f272b423";
  const t3 = "18f37c15582035a1bcc244064a6fca48db1329c53af4a34424928bd756ef9294";

  test("expands HMAC-BLAKE2s outputs the way the whitepaper chains them", () => {
    expect(hex(kdf1(chainingKey, input))).toBe(t1);
    expect(kdf2(chainingKey, input).map(hex)).toEqual([t1, t2]);
    expect(kdf3(chainingKey, input).map(hex)).toEqual([t1, t2, t3]);
  });
});

describe("aead", () => {
  const key = new Uint8Array(32).fill(0x22);
  const counter = 0x0102030405;
  const aad = utf8("aad");

  test("places the counter after 32 zero bits, little-endian, in the nonce", () => {
    expect(hex(aeadSeal(key, counter, utf8("hello"), aad))).toBe("4b46a9135b256870f982e28b55bd1f02604cb9a60f");
  });

  test("opens what it sealed and refuses a changed byte, counter or associated data", () => {
    const sealed = aeadSeal(key, counter, utf8("hello"), aad);
    const tampered = sealed.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 1;

    expect(aeadOpen(key, counter, sealed, aad)).toEqual(utf8("hello"));
    expect(aeadOpen(key, counter, tampered, aad)).toBeNull();
    expect(aeadOpen(key, counter + 1, sealed, aad)).toBeNull();
    expect(aeadOpen(key, counter, sealed, utf8("other"))).toBeNull();
  });
});

describe("x25519", () => {
  const alicePrivate = fromHex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const bobPrivate = fromHex("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb");

  test("matches the RFC 7748 vectors", () => {
    expect(hex(publicKeyOf(alicePrivate))).toBe("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
    expect(hex(publicKeyOf(bobPrivate))).toBe("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
    expect(hex(dh(alicePrivate, publicKeyOf(bobPrivate)))).toBe("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
  });

  test("refuses a low-order public key", () => {
    expect(() => dh(alicePrivate, new Uint8Array(32))).toThrow();
  });
});

describe("tai64n", () => {
  type StampCase = [wallClockMs: number, expected: string];

  test.each<StampCase>([
    [1_700_000_000_000, "400000006553f10a00000000"],
    // 123 ms is 0x0754d4c0 ns; the low 24 bits are cleared.
    [1_700_000_000_123, "400000006553f10a07000000"],
  ])("stamps %p ms as %p", (wallClockMs, expected) => {
    expect(hex(tai64n(wallClockMs))).toBe(expected);
  });
});
