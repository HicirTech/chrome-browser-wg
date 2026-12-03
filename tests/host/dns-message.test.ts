import { describe, expect, test } from "bun:test";

import { encodeAddressQuery, readAddressAnswer } from "../../src/host/net/dns-message";

const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));

interface CapturedReply {
  readonly id: number;
  readonly name: string;
  readonly reply: Uint8Array;
}

/** Replies of a recursive resolver, captured on 2026-12-03 for queries built by `encodeAddressQuery`. They use name
 *  compression, as real servers do. */
const TWO_ADDRESSES: CapturedReply = {
  id: 0x5701,
  name: "example.com",
  reply: bytes(
    "570181800001000200000000076578616d706c6503636f6d0000010001c00c00010001000000000004ac4293f3c00c000100010000000000046814179a",
  ),
};
const ONE_ALIAS: CapturedReply = {
  id: 0x5702,
  name: "www.github.com",
  reply: bytes(
    "570281800001000200000000037777770667697468756203636f6d0000010001c00c000500010000037e0002c010c010000100010000002c000404c3d950",
  ),
};
const TWO_ALIASES: CapturedReply = {
  id: 0x5703,
  name: "www.microsoft.com",
  reply: bytes(
    "57038180000100030000000003777777096d6963726f736f667403636f6d0000010001c00c0005000100000e0d002303777777096d6963726f736f667407636f6d2d632d3307656467656b6579036e657400c02f000500010000038100190665313336373804647363620a616b616d616965646765c04dc05e00010001000000110004172a305d",
  ),
};
const ALIAS_WITHOUT_ADDRESS: CapturedReply = {
  id: 0x5704,
  name: "ipv6.google.com",
  reply: bytes(
    "570481800001000100010000046970763606676f6f676c6503636f6d0000010001c00c000500010000012c00090469707636016cc011c032000600010000003c0026036e7331c01109646e732d61646d696ec0113da62b7a0000038400000384000007080000003c",
  ),
};
const NO_SUCH_NAME: CapturedReply = {
  id: 0x5705,
  name: "wg-split-fixture.invalid",
  reply: bytes("5705818300010000000000001077672d73706c69742d6669787475726507696e76616c69640000010001"),
};

/** Offset of the first answer in TWO_ADDRESSES: the header, then `example.com` and the question's type and class. */
const FIRST_ANSWER_OFFSET = 12 + 13 + 4;
/** The first answer is a name pointer, type, class, TTL, length and four address bytes. */
const LAST_ANSWER_OFFSET = FIRST_ANSWER_OFFSET + 2 + 10 + 4;
const RDLENGTH_OFFSET_IN_RECORD = 2 + 8;

const patched = (reply: Uint8Array, offset: number, values: readonly number[]): Uint8Array => {
  const copy = reply.slice();
  copy.set(values, offset);
  return copy;
};

const read = ({ id, name, reply }: CapturedReply) => readAddressAnswer(reply, id, name);

describe("encodeAddressQuery", () => {
  test("builds a recursive A query in lower case, without the root's dot", () => {
    expect(encodeAddressQuery(0x5701, "Example.COM.")).toEqual(bytes("570101000001000000000000076578616d706c6503636f6d0000010001"));
  });

  test("accepts a name of 253 characters", () => {
    const name = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
    expect(encodeAddressQuery(1, name)).not.toBeNull();
  });

  test.each([
    "",
    ".",
    "a..b",
    `${"a".repeat(64)}.com`,
    ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(62)].join("."),
    "bücher.de",
    "white space.com",
  ])("refuses %p", (name) => {
    expect(encodeAddressQuery(1, name)).toBeNull();
  });
});

describe("readAddressAnswer", () => {
  test("reads every A record of a compressed reply", () => {
    expect(read(TWO_ADDRESSES)).toEqual({ kind: "addresses", addresses: ["172.66.147.243", "104.20.23.154"], ttlSeconds: 0 });
  });

  test.each<[name: string, reply: CapturedReply, addresses: [string, ...string[]], ttlSeconds: number]>([
    [ONE_ALIAS.name, ONE_ALIAS, ["4.195.217.80"], 44],
    [TWO_ALIASES.name, TWO_ALIASES, ["23.42.48.93"], 17],
  ])("follows the CNAME chain of %s", (_name, reply, addresses, ttlSeconds) => {
    expect(read(reply)).toEqual({ kind: "addresses", addresses, ttlSeconds });
  });

  test("reports a name that does not exist", () => {
    expect(read(NO_SUCH_NAME)).toEqual({ kind: "noAddress", reason: "wg-split-fixture.invalid does not exist" });
  });

  test("reports a CNAME chain that ends without an A record", () => {
    expect(read(ALIAS_WITHOUT_ADDRESS)).toEqual({ kind: "noAddress", reason: "ipv6.google.com has no IPv4 address" });
  });

  test.each<[what: string, reply: Uint8Array, id: number, name: string]>([
    ["another query id", TWO_ADDRESSES.reply, TWO_ADDRESSES.id + 1, TWO_ADDRESSES.name],
    ["a query instead of a reply", encodeAddressQuery(TWO_ADDRESSES.id, TWO_ADDRESSES.name)!, TWO_ADDRESSES.id, TWO_ADDRESSES.name],
    ["another question", TWO_ADDRESSES.reply, TWO_ADDRESSES.id, "example.org"],
    ["a datagram shorter than a header", TWO_ADDRESSES.reply.subarray(0, 11), TWO_ADDRESSES.id, TWO_ADDRESSES.name],
  ])("skips %s", (_what, reply, id, name) => {
    expect(readAddressAnswer(reply, id, name)).toEqual({ kind: "unrelated" });
  });

  test.each<[what: string, reply: Uint8Array, reason: string]>([
    ["REFUSED", patched(TWO_ADDRESSES.reply, 2, [0x81, 0x85]), "the server answered REFUSED"],
    ["SERVFAIL", patched(TWO_ADDRESSES.reply, 2, [0x81, 0x82]), "the server answered SERVFAIL"],
    ["a truncated reply", patched(TWO_ADDRESSES.reply, 2, [0x83, 0x80]), "the reply was truncated, and DNS over TCP is not supported"],
    ["a reply cut short", TWO_ADDRESSES.reply.subarray(0, FIRST_ANSWER_OFFSET + 12), "malformed reply: the reply ends early"],
    ["a pointer to itself", patched(TWO_ADDRESSES.reply, FIRST_ANSWER_OFFSET, [0xc0, FIRST_ANSWER_OFFSET]), "malformed reply: compression pointers form a loop"],
    [
      "an A record of 3 bytes",
      patched(TWO_ADDRESSES.reply, LAST_ANSWER_OFFSET + RDLENGTH_OFFSET_IN_RECORD, [0, 3]),
      "malformed reply: an A record is not 4 bytes long",
    ],
  ])("fails the server on %s", (_what, reply, reason) => {
    expect(readAddressAnswer(reply, TWO_ADDRESSES.id, TWO_ADDRESSES.name)).toEqual({ kind: "serverFailed", reason });
  });
});
