/** The part of DNS (RFC 1035) a stub resolver needs: a recursive query for the IPv4 addresses of a name, and reading
 *  them out of the reply, through CNAME chains and name compression. */

import { formatIpAddress } from "./ip-address";

const HEADER_BYTES = 12;
/** QTYPE and QCLASS, after the question's name. */
const QUESTION_TAIL_BYTES = 4;
/** TYPE, CLASS, TTL and RDLENGTH, after a record's name. */
const RECORD_TAIL_BYTES = 10;
const TYPE_A = 1;
const TYPE_CNAME = 5;
const CLASS_IN = 1;
const IPV4_BYTES = 4;
const FLAG_RESPONSE = 0x8000;
const FLAG_TRUNCATED = 0x0200;
const FLAG_RECURSION_DESIRED = 0x0100;
const RCODE_MASK = 0x000f;
const RCODE_NXDOMAIN = 3;
const RCODE_NAMES: Readonly<Record<number, string>> = { 1: "FORMERR", 2: "SERVFAIL", 4: "NOTIMP", 5: "REFUSED" };
const POINTER_TAG = 0xc0;
const MAX_LABEL_BYTES = 63;
/** 255 bytes on the wire (RFC 1035 section 2.3.4) hold at most 253 characters of dotted text. */
const MAX_NAME_WIRE_BYTES = 255;
const MAX_NAME_TEXT_LENGTH = 253;
/** Each compression pointer stands for at least one label, and a name has at most 127 labels. */
const MAX_POINTERS_PER_NAME = 127;
const MAX_CNAME_HOPS = 16;
/** RFC 2181 section 8: a TTL with the top bit set counts as zero. */
const MAX_TTL_SECONDS = 0x7fffffff;

export type AddressAnswer =
  /** Not a reply to this query: keep waiting for one. */
  | { readonly kind: "unrelated" }
  | { readonly kind: "addresses"; readonly addresses: readonly [string, ...string[]]; readonly ttlSeconds: number }
  /** The name does not exist or has no IPv4 address; another server would say the same. */
  | { readonly kind: "noAddress"; readonly reason: string }
  /** This server could not answer; another one might. */
  | { readonly kind: "serverFailed"; readonly reason: string };

const UNRELATED: AddressAnswer = { kind: "unrelated" };

class MalformedReplyError extends Error {}

interface NameAt {
  /** Lower case, without the root's trailing dot. */
  readonly name: string;
  /** Offset of the bytes that follow the name where it was read: after its first pointer or its root label. */
  readonly next: number;
}

interface ResourceRecord {
  readonly owner: string;
  readonly type: number;
  readonly recordClass: number;
  readonly ttlSeconds: number;
  readonly dataStart: number;
  readonly dataLength: number;
}

const canonicalName = (name: string): string => (name.endsWith(".") ? name.slice(0, -1) : name).toLowerCase();

/** Browsers send internationalised names in punycode, so a name outside printable ASCII is refused. */
const labelsOf = (name: string): string[] | null => {
  const text = canonicalName(name);
  const labels = text.split(".");
  const isValid =
    text.length > 0 &&
    text.length <= MAX_NAME_TEXT_LENGTH &&
    /^[\x21-\x7e]+$/.test(text) &&
    labels.every((label) => label.length > 0 && label.length <= MAX_LABEL_BYTES);
  return isValid ? labels : null;
};

/** A recursive query for the A records of `name`, or null when DNS cannot carry the name. */
export const encodeAddressQuery = (id: number, name: string): Uint8Array | null => {
  const labels = labelsOf(name);

  if (labels === null) {
    return null;
  }

  const nameBytes = labels.reduce((total, label) => total + 1 + label.length, 1);
  const query = new Uint8Array(HEADER_BYTES + nameBytes + QUESTION_TAIL_BYTES);
  const view = new DataView(query.buffer);
  view.setUint16(0, id);
  view.setUint16(2, FLAG_RECURSION_DESIRED);
  view.setUint16(4, 1);
  let offset = HEADER_BYTES;

  for (const label of labels) {
    query[offset] = label.length;
    query.set(new TextEncoder().encode(label), offset + 1);
    offset += 1 + label.length;
  }

  // `offset` is at the root label, which is already zero.
  view.setUint16(offset + 1, TYPE_A);
  view.setUint16(offset + 3, CLASS_IN);
  return query;
};

const byteAt = (reply: Uint8Array, offset: number): number => {
  const value = reply[offset];

  if (value === undefined) {
    throw new MalformedReplyError("the reply ends early");
  }

  return value;
};

const readName = (reply: Uint8Array, start: number): NameAt => {
  const labels: string[] = [];
  let offset = start;
  let next: number | null = null;
  let pointers = 0;
  let wireBytes = 1;

  for (;;) {
    const length = byteAt(reply, offset);

    if (length === 0) {
      return { name: labels.join(".").toLowerCase(), next: next ?? offset + 1 };
    }

    if (length >= POINTER_TAG) {
      pointers += 1;

      if (pointers > MAX_POINTERS_PER_NAME) {
        throw new MalformedReplyError("compression pointers form a loop");
      }

      next ??= offset + 2;
      offset = ((length - POINTER_TAG) << 8) | byteAt(reply, offset + 1);
      continue;
    }

    if (length > MAX_LABEL_BYTES) {
      throw new MalformedReplyError("a label has a reserved type");
    }

    wireBytes += 1 + length;

    if (wireBytes > MAX_NAME_WIRE_BYTES) {
      throw new MalformedReplyError("a name is longer than 255 bytes");
    }

    if (offset + 1 + length > reply.length) {
      throw new MalformedReplyError("the reply ends early");
    }

    labels.push(String.fromCharCode(...reply.subarray(offset + 1, offset + 1 + length)));
    offset += 1 + length;
  }
};

const readRecords = (reply: Uint8Array, view: DataView, start: number, count: number): ResourceRecord[] => {
  const records: ResourceRecord[] = [];
  let offset = start;

  for (let index = 0; index < count; index += 1) {
    const { name, next } = readName(reply, offset);
    const dataStart = next + RECORD_TAIL_BYTES;

    if (dataStart > reply.length) {
      throw new MalformedReplyError("the reply ends early");
    }

    const ttlSeconds = view.getUint32(next + 4);
    const dataLength = view.getUint16(next + 8);
    offset = dataStart + dataLength;

    if (offset > reply.length) {
      throw new MalformedReplyError("the reply ends early");
    }

    records.push({
      owner: name,
      type: view.getUint16(next),
      recordClass: view.getUint16(next + 2),
      ttlSeconds: ttlSeconds > MAX_TTL_SECONDS ? 0 : ttlSeconds,
      dataStart,
      dataLength,
    });
  }

  return records;
};

const isRecordOf = (record: ResourceRecord, type: number, owner: string): boolean =>
  record.type === type && record.recordClass === CLASS_IN && record.owner === owner;

const addressOf = (reply: Uint8Array, record: ResourceRecord): string => {
  if (record.dataLength !== IPV4_BYTES) {
    throw new MalformedReplyError("an A record is not 4 bytes long");
  }

  return formatIpAddress(reply.subarray(record.dataStart, record.dataStart + IPV4_BYTES));
};

/** Follows the CNAME chain from `name`, then takes the A records of the name it ends at. */
const addressesOf = (reply: Uint8Array, name: string, records: readonly ResourceRecord[]): AddressAnswer => {
  let owner = canonicalName(name);
  let ttlSeconds = MAX_TTL_SECONDS;

  for (let hops = 0; ; hops += 1) {
    const alias = records.find((record) => isRecordOf(record, TYPE_CNAME, owner));

    if (alias === undefined) {
      break;
    }

    if (hops === MAX_CNAME_HOPS) {
      return { kind: "serverFailed", reason: `the CNAME chain of ${name} is longer than ${MAX_CNAME_HOPS}` };
    }

    owner = readName(reply, alias.dataStart).name;
    ttlSeconds = Math.min(ttlSeconds, alias.ttlSeconds);
  }

  const [first, ...rest] = records.filter((record) => isRecordOf(record, TYPE_A, owner));

  if (first === undefined) {
    return { kind: "noAddress", reason: `${name} has no IPv4 address` };
  }

  return {
    kind: "addresses",
    addresses: [addressOf(reply, first), ...rest.map((record) => addressOf(reply, record))],
    ttlSeconds: Math.min(ttlSeconds, first.ttlSeconds, ...rest.map((record) => record.ttlSeconds)),
  };
};

/** Reads a datagram that arrived for the query `encodeAddressQuery(id, name)` built. */
export const readAddressAnswer = (reply: Uint8Array, id: number, name: string): AddressAnswer => {
  if (reply.length < HEADER_BYTES) {
    return UNRELATED;
  }

  const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
  const flags = view.getUint16(2);

  if (view.getUint16(0) !== id || (flags & FLAG_RESPONSE) === 0 || view.getUint16(4) !== 1) {
    return UNRELATED;
  }

  try {
    const question = readName(reply, HEADER_BYTES);
    const answersStart = question.next + QUESTION_TAIL_BYTES;

    if (answersStart > reply.length) {
      throw new MalformedReplyError("the reply ends early");
    }

    const isOurQuestion =
      question.name === canonicalName(name) &&
      view.getUint16(question.next) === TYPE_A &&
      view.getUint16(question.next + 2) === CLASS_IN;

    if (!isOurQuestion) {
      return UNRELATED;
    }

    if ((flags & FLAG_TRUNCATED) !== 0) {
      return { kind: "serverFailed", reason: "the reply was truncated, and DNS over TCP is not supported" };
    }

    const rcode = flags & RCODE_MASK;

    if (rcode === RCODE_NXDOMAIN) {
      return { kind: "noAddress", reason: `${name} does not exist` };
    }

    if (rcode !== 0) {
      return { kind: "serverFailed", reason: `the server answered ${RCODE_NAMES[rcode] ?? `with code ${rcode}`}` };
    }

    return addressesOf(reply, name, readRecords(reply, view, answersStart, view.getUint16(6)));
  } catch (cause) {
    if (cause instanceof MalformedReplyError) {
      return { kind: "serverFailed", reason: `malformed reply: ${cause.message}` };
    }

    throw cause;
  }
};
