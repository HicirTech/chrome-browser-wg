/** Parser for the wg-quick configuration format that wg-easy and most VPN providers export. It keeps what a
 *  single-peer userspace client needs and ignores everything else (PostUp, Table, SaveConfig, ...). */

import { isIpv4, parseCidr, parseIpAddress, type CidrRange } from "./net/ip-address";

export const DEFAULT_MTU = 1420;
const MIN_MTU = 576;
const MAX_MTU = 1500;
const MAX_KEEPALIVE_SECONDS = 65535;
const KEY_BYTES = 32;
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

export interface WgEndpoint {
  readonly host: string;
  readonly port: number;
}

export interface WgConfig {
  readonly privateKey: Uint8Array;
  readonly addresses: readonly CidrRange[];
  /** IPv4 servers only: names are resolved inside the tunnel, whose stack is IPv4-only. */
  readonly dnsServers: readonly Uint8Array[];
  readonly mtu: number;
  readonly peerPublicKey: Uint8Array;
  readonly presharedKey: Uint8Array | null;
  readonly endpoint: WgEndpoint;
  readonly allowedIps: readonly CidrRange[];
  /** null when persistent keepalive is off. */
  readonly persistentKeepaliveSeconds: number | null;
}

export type WgConfigResult =
  | { readonly ok: true; readonly config: WgConfig }
  | { readonly ok: false; readonly error: string };

type Fields = Map<string, string[]>;

class ConfigError extends Error {}

function fail(message: string): never {
  throw new ConfigError(message);
}

const lastValue = (fields: Fields, key: string): string | undefined => fields.get(key)?.at(-1);

const listValues = (fields: Fields, key: string): string[] =>
  (fields.get(key) ?? [])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");

/** Key material never appears in an error message. */
const decodeKey = (value: string | undefined, name: string): Uint8Array => {
  if (value === undefined) {
    fail(`missing ${name}`);
  }

  const bytes = BASE64_KEY.test(value) ? new Uint8Array(Buffer.from(value, "base64")) : null;
  return bytes?.byteLength === KEY_BYTES ? bytes : fail(`${name} is not a base64 WireGuard key`);
};

const readSections = (text: string): { interfaceFields: Fields; peers: Fields[] } => {
  let interfaceFields: Fields | null = null;
  const peers: Fields[] = [];
  let current: Fields | null = null;

  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const section = /^\[\s*(\w+)\s*\]$/.exec(line)?.[1]?.toLowerCase();

    if (line === "") {
      continue;
    }

    if (section === "interface") {
      interfaceFields = interfaceFields === null ? new Map() : fail(`line ${index + 1}: second [Interface] section`);
      current = interfaceFields;
      continue;
    }

    if (section === "peer") {
      current = new Map();
      peers.push(current);
      continue;
    }

    const separator = line.indexOf("=");

    if (section !== undefined || current === null || separator <= 0) {
      fail(`line ${index + 1}: expected "Key = Value" inside an [Interface] or [Peer] section`);
    }

    const key = line.slice(0, separator).trim().toLowerCase();
    current.set(key, [...(current.get(key) ?? []), line.slice(separator + 1).trim()]);
  }

  return { interfaceFields: interfaceFields ?? fail("missing [Interface] section"), peers };
};

const parseMtu = (value: string | undefined): number => {
  const mtu = value === undefined ? DEFAULT_MTU : Number(value);
  const isValid = Number.isInteger(mtu) && mtu >= MIN_MTU && mtu <= MAX_MTU;
  return isValid ? mtu : fail(`MTU must be an integer from ${MIN_MTU} to ${MAX_MTU}`);
};

const parseInterface = (fields: Fields): Pick<WgConfig, "privateKey" | "addresses" | "dnsServers" | "mtu"> => {
  const addresses = listValues(fields, "address").map(
    (text) => parseCidr(text) ?? fail(`Address "${text}" is not an IP address or CIDR range`),
  );

  if (!addresses.some((range) => isIpv4(range.address))) {
    fail("Address needs an IPv4 entry: the tunnel stack is IPv4-only");
  }

  // Non-address DNS entries are search domains, which a proxy never needs.
  const dnsServers = listValues(fields, "dns")
    .map(parseIpAddress)
    .filter((address): address is Uint8Array => address !== null && isIpv4(address));

  if (dnsServers.length === 0) {
    fail("DNS needs an IPv4 server: routed sites are resolved inside the tunnel");
  }

  return { privateKey: decodeKey(lastValue(fields, "privatekey"), "PrivateKey"), addresses, dnsServers, mtu: parseMtu(lastValue(fields, "mtu")) };
};

const parseEndpoint = (value: string | undefined): WgEndpoint => {
  if (value === undefined) {
    fail("missing Endpoint in [Peer]: a client must know where its server is");
  }

  const match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(value) ?? /^([^\s:[\]]+):(\d{1,5})$/.exec(value);
  const host = match?.[1];
  const port = Number(match?.[2]);
  return host !== undefined && port >= 1 && port <= 65535 ? { host, port } : fail(`Endpoint "${value}" is not host:port`);
};

const parseKeepalive = (value: string | undefined): number | null => {
  if (value === undefined || value.toLowerCase() === "off") {
    return null;
  }

  const seconds = Number(value);

  if (!/^\d{1,5}$/.test(value) || seconds > MAX_KEEPALIVE_SECONDS) {
    fail(`PersistentKeepalive "${value}" is neither off nor 0 to ${MAX_KEEPALIVE_SECONDS}`);
  }

  return seconds === 0 ? null : seconds;
};

const parsePeer = (
  fields: Fields,
): Pick<WgConfig, "peerPublicKey" | "presharedKey" | "endpoint" | "allowedIps" | "persistentKeepaliveSeconds"> => {
  const presharedKey = lastValue(fields, "presharedkey");
  const allowedIps = listValues(fields, "allowedips").map(
    (text) => parseCidr(text) ?? fail(`AllowedIPs entry "${text}" is not a CIDR range`),
  );

  if (allowedIps.length === 0) {
    fail("missing AllowedIPs in [Peer]");
  }

  return {
    peerPublicKey: decodeKey(lastValue(fields, "publickey"), "PublicKey"),
    presharedKey: presharedKey === undefined ? null : decodeKey(presharedKey, "PresharedKey"),
    endpoint: parseEndpoint(lastValue(fields, "endpoint")),
    allowedIps,
    persistentKeepaliveSeconds: parseKeepalive(lastValue(fields, "persistentkeepalive")),
  };
};

export const parseWgConfig = (text: string): WgConfigResult => {
  try {
    const { interfaceFields, peers } = readSections(text);
    const [peer] = peers;

    if (peer === undefined || peers.length > 1) {
      fail(`expected exactly one [Peer] section, found ${peers.length}`);
    }

    return { ok: true, config: { ...parseInterface(interfaceFields), ...parsePeer(peer) } };
  } catch (cause) {
    if (cause instanceof ConfigError) {
      return { ok: false, error: cause.message };
    }

    throw cause;
  }
};
