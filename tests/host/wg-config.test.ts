import { describe, expect, test } from "bun:test";

import { formatCidr, formatIpAddress } from "../../src/host/net/ip-address";
import { DEFAULT_MTU, parseWgConfig } from "../../src/host/wg-config";
import { generatePrivateKey } from "../../src/host/wireguard/crypto";

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const PRIVATE_KEY = base64(generatePrivateKey());
const PUBLIC_KEY = base64(generatePrivateKey());
const PRESHARED_KEY = base64(generatePrivateKey());

interface ConfigFields {
  readonly interfaceLines: readonly string[];
  readonly peerLines: readonly string[];
  readonly peers: number;
}

/** A config shaped like a wg-easy export; each test overrides only what it is about. */
const configText = (fields: Partial<ConfigFields> = {}): string => {
  const {
    interfaceLines = [
      `PrivateKey = ${PRIVATE_KEY}`,
      "Address = 10.8.0.5/24, fdcc:ad94:bacf:61a4::cafe:5/112",
      "DNS = 172.16.30.53, fdcc::53",
      "MTU = 1420",
    ],
    peerLines = [
      `PublicKey = ${PUBLIC_KEY}`,
      `PresharedKey = ${PRESHARED_KEY}`,
      "AllowedIPs = 0.0.0.0/0, ::/0",
      "PersistentKeepalive = 0",
      "Endpoint = vpn.example.test:19081",
    ],
    peers = 1,
  } = fields;
  const peer = ["[Peer]", ...peerLines].join("\n");
  return ["[Interface]", ...interfaceLines, ...Array<string>(peers).fill(peer)].join("\n");
};

const parse = (fields: Partial<ConfigFields> = {}) => parseWgConfig(configText(fields));

describe("parseWgConfig", () => {
  test("reads a wg-easy export", () => {
    const result = parse();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(base64(result.config.privateKey)).toBe(PRIVATE_KEY);
    expect(base64(result.config.peerPublicKey)).toBe(PUBLIC_KEY);
    expect(result.config.presharedKey === null ? null : base64(result.config.presharedKey)).toBe(PRESHARED_KEY);
    expect(result.config.addresses.map(formatCidr)).toEqual(["10.8.0.5/24", "fdcc:ad94:bacf:61a4::cafe:5/112"]);
    expect(result.config.dnsServers.map(formatIpAddress)).toEqual(["172.16.30.53"]);
    expect(result.config.allowedIps.map(formatCidr)).toEqual(["0.0.0.0/0", "::/0"]);
    expect(result.config.endpoint).toEqual({ host: "vpn.example.test", port: 19081 });
    expect(result.config.persistentKeepaliveSeconds).toBeNull();
    expect(result.config.mtu).toBe(1420);
  });

  test("accepts comments, CRLF line ends, any key case and an IPv6 endpoint", () => {
    const text = configText({
      peerLines: [`publickey = ${PUBLIC_KEY}`, "ALLOWEDIPS = 10.8.0.0/24 # home only", "Endpoint = [2001:db8::1]:51820", "PersistentKeepalive = 25"],
    }).replaceAll("\n", "\r\n");

    const result = parseWgConfig(`# exported by wg-easy\r\n${text}`);

    expect(result.ok && result.config.endpoint).toEqual({ host: "2001:db8::1", port: 51820 });
    expect(result.ok && result.config.persistentKeepaliveSeconds).toBe(25);
    expect(result.ok && result.config.presharedKey).toBeNull();
  });

  test("defaults the MTU when the config leaves it out", () => {
    const result = parse({ interfaceLines: [`PrivateKey = ${PRIVATE_KEY}`, "Address = 10.8.0.5/24", "DNS = 10.6.0.1"] });

    expect(result.ok && result.config.mtu).toBe(DEFAULT_MTU);
  });

  type RejectCase = [label: string, fields: Partial<ConfigFields>, message: string];

  test.each<RejectCase>([
    ["no private key", { interfaceLines: ["Address = 10.8.0.5/24", "DNS = 10.6.0.1"] }, "missing PrivateKey"],
    ["no IPv4 address", { interfaceLines: [`PrivateKey = ${PRIVATE_KEY}`, "Address = fdcc::5/112", "DNS = 10.6.0.1"] }, "IPv4"],
    ["no IPv4 DNS server", { interfaceLines: [`PrivateKey = ${PRIVATE_KEY}`, "Address = 10.8.0.5/24", "DNS = fdcc::53"] }, "DNS"],
    ["an MTU above the limit", { interfaceLines: [`PrivateKey = ${PRIVATE_KEY}`, "Address = 10.8.0.5/24", "DNS = 10.6.0.1", "MTU = 1501"] }, "MTU"],
    ["two peers", { peers: 2 }, "exactly one [Peer]"],
    ["no endpoint", { peerLines: [`PublicKey = ${PUBLIC_KEY}`, "AllowedIPs = 0.0.0.0/0"] }, "Endpoint"],
    ["no AllowedIPs", { peerLines: [`PublicKey = ${PUBLIC_KEY}`, "Endpoint = vpn.example.test:1"] }, "AllowedIPs"],
  ])("rejects a config with %s", (_label, fields, message) => {
    const result = parse(fields);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(message);
  });

  test("never repeats key material in an error", () => {
    const brokenKey = `${PRIVATE_KEY.slice(0, 20)}!!${PRIVATE_KEY.slice(22)}`;

    const result = parse({ interfaceLines: [`PrivateKey = ${brokenKey}`, "Address = 10.8.0.5/24", "DNS = 10.6.0.1"] });

    expect(result.ok ? "" : result.error).toBe("PrivateKey is not a base64 WireGuard key");
  });
});
