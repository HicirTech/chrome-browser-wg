/** IPv4 and IPv6 addresses as network-order byte arrays (4 or 16 bytes), and CIDR ranges over them. */

export interface CidrRange {
  readonly address: Uint8Array;
  readonly prefixLength: number;
}

const IPV4_BYTES = 4;
const IPV6_GROUPS = 8;

const parseIpv4 = (text: string): Uint8Array | null => {
  const parts = text.split(".");

  if (parts.length !== IPV4_BYTES) {
    return null;
  }

  const bytes = new Uint8Array(IPV4_BYTES);

  for (const [index, part] of parts.entries()) {
    const value = Number(part);

    if (!/^\d{1,3}$/.test(part) || value > 255) {
      return null;
    }

    bytes[index] = value;
  }

  return bytes;
};

/** Expands `a::b` into its eight groups; embedded IPv4 notation is not accepted. */
const ipv6Groups = (text: string): string[] | null => {
  const halves = text.split("::");

  if (halves.length > 2) {
    return null;
  }

  const head = halves[0] ? halves[0].split(":") : [];

  if (halves.length === 1) {
    return head;
  }

  const tail = halves[1] ? halves[1].split(":") : [];
  const missing = IPV6_GROUPS - head.length - tail.length;
  return missing >= 1 ? [...head, ...Array<string>(missing).fill("0"), ...tail] : null;
};

const parseIpv6 = (text: string): Uint8Array | null => {
  const groups = ipv6Groups(text);

  if (groups === null || groups.length !== IPV6_GROUPS) {
    return null;
  }

  const bytes = new Uint8Array(IPV6_GROUPS * 2);

  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) {
      return null;
    }

    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }

  return bytes;
};

export const parseIpAddress = (text: string): Uint8Array | null =>
  text.includes(":") ? parseIpv6(text) : parseIpv4(text);

/** A missing prefix length means a single address (/32 or /128). */
export const parseCidr = (text: string): CidrRange | null => {
  const [addressText = "", prefixText, ...rest] = text.trim().split("/");
  const address = parseIpAddress(addressText);

  if (address === null || rest.length > 0) {
    return null;
  }

  const maxPrefixLength = address.byteLength * 8;

  if (prefixText === undefined) {
    return { address, prefixLength: maxPrefixLength };
  }

  const prefixLength = Number(prefixText);
  const isValidPrefix = /^\d{1,3}$/.test(prefixText) && prefixLength <= maxPrefixLength;
  return isValidPrefix ? { address, prefixLength } : null;
};

export const isIpv4 = (address: Uint8Array): boolean => address.byteLength === IPV4_BYTES;

export const cidrContains = (range: CidrRange, address: Uint8Array): boolean => {
  if (range.address.byteLength !== address.byteLength) {
    return false;
  }

  const wholeBytes = Math.floor(range.prefixLength / 8);

  for (let index = 0; index < wholeBytes; index++) {
    if (range.address[index] !== address[index]) {
      return false;
    }
  }

  const remainingBits = range.prefixLength % 8;

  if (remainingBits === 0) {
    return true;
  }

  const mask = (0xff << (8 - remainingBits)) & 0xff;
  return ((range.address[wholeBytes] ?? 0) & mask) === ((address[wholeBytes] ?? 0) & mask);
};

const longestZeroRun = (groups: readonly number[]): { start: number; length: number } => {
  let best = { start: -1, length: 0 };
  let start = -1;

  for (let index = 0; index <= groups.length; index++) {
    if (index < groups.length && groups[index] === 0) {
      start = start < 0 ? index : start;
      continue;
    }

    if (start >= 0 && index - start > best.length) {
      best = { start, length: index - start };
    }

    start = -1;
  }

  return best;
};

const formatIpv6 = (bytes: Uint8Array): string => {
  const groups = Array.from({ length: IPV6_GROUPS }, (_, index) =>
    ((bytes[index * 2] ?? 0) << 8) | (bytes[index * 2 + 1] ?? 0),
  );
  const hex = groups.map((group) => group.toString(16));
  const zeros = longestZeroRun(groups);

  if (zeros.length < 2) {
    return hex.join(":");
  }

  return `${hex.slice(0, zeros.start).join(":")}::${hex.slice(zeros.start + zeros.length).join(":")}`;
};

export const formatIpAddress = (address: Uint8Array): string =>
  isIpv4(address) ? Array.from(address).join(".") : formatIpv6(address);

export const formatCidr = (range: CidrRange): string =>
  `${formatIpAddress(range.address)}/${range.prefixLength}`;
