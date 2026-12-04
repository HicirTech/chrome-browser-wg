import { describe, expect, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";

import { extensionIdOf, packCrx } from "../../scripts/crx";

// The CRX is read back with a protocol buffer reader written here from Chromium's crx3.proto, and its signature
// checked with node:crypto. The browser installing the packed extension is the final check (README, Release).

const HEADER_SHA256_WITH_RSA = 2;
const HEADER_SIGNED_HEADER_DATA = 10000;
const PROOF_PUBLIC_KEY = 1;
const PROOF_SIGNATURE = 2;
const SIGNED_DATA_CRX_ID = 1;

const readVarint = (bytes: Uint8Array, offset: number): { value: number; next: number } => {
  let value = 0;
  let scale = 1;
  let position = offset;

  for (;;) {
    const byte = bytes[position] ?? 0;
    position += 1;
    value += (byte & 0x7f) * scale;

    if (byte < 0x80) {
      return { value, next: position };
    }

    scale *= 0x80;
  }
};

/** The length-delimited fields of a message by field number; fails on any other wire type. */
const readFields = (bytes: Uint8Array): Map<number, Uint8Array[]> => {
  const fields = new Map<number, Uint8Array[]>();

  for (let offset = 0; offset < bytes.byteLength; ) {
    const tag = readVarint(bytes, offset);
    expect(tag.value % 8).toBe(2);
    const length = readVarint(bytes, tag.next);
    const number = Math.floor(tag.value / 8);
    fields.set(number, [...(fields.get(number) ?? []), bytes.subarray(length.next, length.next + length.value)]);
    offset = length.next + length.value;
  }

  return fields;
};

const only = (fields: Map<number, Uint8Array[]>, number: number): Uint8Array => {
  const values = fields.get(number) ?? [];
  expect(values.length).toBe(1);
  return values[0] ?? new Uint8Array(0);
};

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = new Uint8Array(createPublicKey(privateKey).export({ type: "spki", format: "der" }));
const archive = new TextEncoder().encode("PK\u0003\u0004 stands in for the extension's zip");

/** The parts of a CRX3 file, as Chrome's verifier splits it. */
const parse = (crx: Uint8Array) => {
  const view = new DataView(crx.buffer, crx.byteOffset, crx.byteLength);
  const headerLength = view.getUint32(8, true);
  const header = readFields(crx.subarray(12, 12 + headerLength));
  const proof = readFields(only(header, HEADER_SHA256_WITH_RSA));
  const signedHeaderData = only(header, HEADER_SIGNED_HEADER_DATA);

  return {
    magic: new TextDecoder().decode(crx.subarray(0, 4)),
    version: view.getUint32(4, true),
    publicKey: only(proof, PROOF_PUBLIC_KEY),
    signature: only(proof, PROOF_SIGNATURE),
    signedHeaderData,
    crxId: only(readFields(signedHeaderData), SIGNED_DATA_CRX_ID),
    archive: crx.subarray(12 + headerLength),
  };
};

const signedBytes = (signedHeaderData: Uint8Array, zipBytes: Uint8Array): Uint8Array => {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, signedHeaderData.byteLength, true);
  return Buffer.concat([Buffer.from("CRX3 SignedData\x00"), length, signedHeaderData, zipBytes]);
};

describe("packCrx", () => {
  test("writes Cr24, format 3, the developer key, the ID behind it, and the archive unchanged", () => {
    const crx = parse(packCrx(archive, privateKey));

    expect(crx.magic).toBe("Cr24");
    expect(crx.version).toBe(3);
    expect(crx.publicKey).toEqual(publicKey);
    expect(crx.crxId).toEqual(new Uint8Array(createHash("sha256").update(publicKey).digest().subarray(0, 16)));
    expect(crx.archive).toEqual(archive);
  });

  test("signs the signed header data and the archive with the key, RSA PKCS#1 v1.5 over SHA-256", () => {
    const crx = parse(packCrx(archive, privateKey));
    const tampered = crx.archive.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 1;

    const key = createPublicKey({ key: Buffer.from(crx.publicKey), format: "der", type: "spki" });

    expect(verify("sha256", signedBytes(crx.signedHeaderData, crx.archive), key, crx.signature)).toBe(true);
    expect(verify("sha256", signedBytes(crx.signedHeaderData, tampered), key, crx.signature)).toBe(false);
  });

  test("names the extension as Chrome does: the crx_id's hex digits mapped to a-p", () => {
    const crx = parse(packCrx(archive, privateKey));
    const expected = [...Buffer.from(crx.crxId).toString("hex")].map((digit) => "abcdefghijklmnop"[Number.parseInt(digit, 16)]).join("");

    expect(extensionIdOf(publicKey)).toBe(expected);
  });

  test("refuses a key that is not RSA", () => {
    const { privateKey: ecKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

    expect(() => packCrx(archive, ecKey)).toThrow("must be RSA");
  });
});
