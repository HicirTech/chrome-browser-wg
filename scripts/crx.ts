/** CRX3, the signed package Chrome and Edge install an extension from (components/crx_file/crx3.proto in Chromium):
 *  "Cr24", format version 3, the length of a CrxFileHeader protocol buffer, that header, then the zip. The header
 *  holds the developer key and its RSA SHA-256 signature over "CRX3 SignedData\0", the length of the signed header
 *  data, that data (the 16 bytes behind the extension ID) and the zip. The browser derives the extension ID from the
 *  key, so whoever holds the private key controls the ID. */

import { createHash, createPublicKey, sign, type KeyObject } from "node:crypto";

import { concatBytes, u32le } from "../src/shared/bytes";

const MAGIC = "Cr24";
const FORMAT_VERSION = 3;
const SIGNATURE_CONTEXT = "CRX3 SignedData\x00";
const ID_BYTES = 16;

/** Field numbers from crx3.proto; every field written here is bytes, so length-delimited. */
const HEADER_SHA256_WITH_RSA = 2;
const HEADER_SIGNED_HEADER_DATA = 10000;
const PROOF_PUBLIC_KEY = 1;
const PROOF_SIGNATURE = 2;
const SIGNED_DATA_CRX_ID = 1;
const WIRE_TYPE_LENGTH_DELIMITED = 2;

const encoder = new TextEncoder();

const varint = (value: number): Uint8Array => {
  const bytes: number[] = [];
  let rest = value;

  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }

  bytes.push(rest);
  return Uint8Array.from(bytes);
};

const bytesField = (number: number, payload: Uint8Array): Uint8Array =>
  concatBytes(varint(number * 8 + WIRE_TYPE_LENGTH_DELIMITED), varint(payload.byteLength), payload);

const publicKeyDer = (privateKey: KeyObject): Uint8Array =>
  new Uint8Array(createPublicKey(privateKey).export({ type: "spki", format: "der" }));

/** Chrome's ID for a public key (SubjectPublicKeyInfo, DER): the first 16 bytes of its SHA-256, each hex digit
 *  mapped to a-p. */
export const extensionIdOf = (publicKey: Uint8Array): string =>
  [...createHash("sha256").update(publicKey).digest("hex").slice(0, ID_BYTES * 2)]
    .map((digit) => String.fromCharCode("a".charCodeAt(0) + Number.parseInt(digit, 16)))
    .join("");

export const extensionIdOfPrivateKey = (privateKey: KeyObject): string => extensionIdOf(publicKeyDer(privateKey));

/** `archive` is the extension's zip; `privateKey` an RSA key, as Chrome's "Pack extension" writes it. */
export const packCrx = (archive: Uint8Array, privateKey: KeyObject): Uint8Array => {
  if (privateKey.asymmetricKeyType !== "rsa") {
    throw new Error(`crx: the key must be RSA, not ${privateKey.asymmetricKeyType ?? "unknown"}`);
  }

  const publicKey = publicKeyDer(privateKey);
  const crxId = createHash("sha256").update(publicKey).digest().subarray(0, ID_BYTES);
  const signedHeaderData = bytesField(SIGNED_DATA_CRX_ID, crxId);
  const signature = sign(
    "sha256",
    concatBytes(encoder.encode(SIGNATURE_CONTEXT), u32le(signedHeaderData.byteLength), signedHeaderData, archive),
    privateKey,
  );
  const header = concatBytes(
    bytesField(HEADER_SHA256_WITH_RSA, concatBytes(bytesField(PROOF_PUBLIC_KEY, publicKey), bytesField(PROOF_SIGNATURE, signature))),
    bytesField(HEADER_SIGNED_HEADER_DATA, signedHeaderData),
  );

  return concatBytes(encoder.encode(MAGIC), u32le(FORMAT_VERSION), u32le(header.byteLength), header, archive);
};
