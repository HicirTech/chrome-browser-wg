import { describe, expect, test } from "bun:test";

import { cidrContains, formatIpAddress, parseCidr, parseIpAddress } from "../../src/host/net/ip-address";

const address = (text: string): Uint8Array => parseIpAddress(text)!;

describe("parseIpAddress and formatIpAddress", () => {
  type RoundTripCase = [input: string, formatted: string];

  test.each<RoundTripCase>([
    ["172.16.30.53", "172.16.30.53"],
    ["fdcc:ad94:bacf:61a4::cafe:5", "fdcc:ad94:bacf:61a4::cafe:5"],
    ["::", "::"],
    ["2001:DB8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
  ])("reads %p and writes it as %p", (input, formatted) => {
    expect(formatIpAddress(address(input))).toBe(formatted);
  });

  test.each(["256.1.1.1", "1.2.3", "1.2.3.4.5", "a.b.c.d", "1::2::3", "12345::", "::ffff:1.2.3.4"])("rejects %p", (input) => {
    expect(parseIpAddress(input)).toBeNull();
  });
});

describe("cidrContains", () => {
  type ContainsCase = [range: string, candidate: string, isInside: boolean];

  test.each<ContainsCase>([
    ["10.8.0.0/24", "10.8.0.255", true],
    ["10.8.0.0/24", "10.8.1.0", false],
    ["172.16.0.0/12", "172.31.255.255", true],
    ["172.16.0.0/12", "172.32.0.0", false],
    ["0.0.0.0/0", "8.8.8.8", true],
    ["0.0.0.0/0", "2001:db8::1", false],
    ["10.8.0.5", "10.8.0.5", true],
    ["10.8.0.5", "10.8.0.6", false],
  ])("%p contains %p: %p", (range, candidate, isInside) => {
    expect(cidrContains(parseCidr(range)!, address(candidate))).toBe(isInside);
  });

  test("rejects prefix lengths beyond the address size", () => {
    expect(parseCidr("10.0.0.0/33")).toBeNull();
    expect(parseCidr("::/129")).toBeNull();
  });
});
