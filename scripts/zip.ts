/** Zip archives Chrome, Edge and Windows Explorer all read, written by hand as avLoaderChromePlugin's package script
 *  does: there is no zip dependency and the format is short. Each entry is a local header plus its data, deflated
 *  unless that grows it; then the central directory and the end record. A fixed timestamp and the caller's entry
 *  order make the same input always produce the same archive. */

import { deflateRawSync } from "node:zlib";

import { concatBytes, u16le, u32le } from "../src/shared/bytes";
import { crc32 } from "./crc32";

/** 1980-01-01, the earliest a DOS timestamp can express. */
const DOS_TIME = 0;
const DOS_DATE = 0x0021;
const VERSION = 20;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
/** Without zip64 records, sizes and offsets are 32-bit and the entry count 16-bit. */
const MAX_SIZE = 0xffffffff;
const MAX_ENTRIES = 0xffff;

export interface ZipEntry {
  /** Path inside the archive, forward-slashed, printable ASCII. */
  readonly name: string;
  readonly data: Uint8Array;
}

export const zip = (entries: readonly ZipEntry[]): Uint8Array => {
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`zip: ${entries.length} entries need zip64`);
  }

  const encoder = new TextEncoder();
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    // Other names need the UTF-8 flag, and a backslash means a Windows path slipped through.
    if (!/^[\x20-\x5b\x5d-\x7e]+$/.test(entry.name)) {
      throw new Error(`zip: entry name ${JSON.stringify(entry.name)} must be printable ASCII without backslashes`);
    }

    const name = encoder.encode(entry.name);
    const deflated = new Uint8Array(deflateRawSync(entry.data, { level: 9 }));
    // Deflate can grow incompressible data; store it verbatim when it does.
    const stored = deflated.byteLength >= entry.data.byteLength;
    const body = stored ? entry.data : deflated;
    const method = stored ? METHOD_STORED : METHOD_DEFLATED;
    const sum = crc32(entry.data);

    if (entry.data.byteLength > MAX_SIZE || offset > MAX_SIZE) {
      throw new Error(`zip: ${entry.name} needs zip64`);
    }

    const sizes = [u32le(sum), u32le(body.byteLength), u32le(entry.data.byteLength), u16le(name.byteLength)];
    const header = concatBytes(
      u32le(LOCAL_HEADER_SIGNATURE),
      u16le(VERSION),
      u16le(0),
      u16le(method),
      u16le(DOS_TIME),
      u16le(DOS_DATE),
      ...sizes,
      u16le(0),
      name,
    );

    central.push(
      concatBytes(
        u32le(CENTRAL_HEADER_SIGNATURE),
        u16le(VERSION),
        u16le(VERSION),
        u16le(0),
        u16le(method),
        u16le(DOS_TIME),
        u16le(DOS_DATE),
        ...sizes,
        u16le(0),
        u16le(0),
        u16le(0),
        u16le(0),
        u32le(0),
        u32le(offset),
        name,
      ),
    );

    local.push(header, body);
    offset += header.byteLength + body.byteLength;
  }

  const directory = concatBytes(...central);
  return concatBytes(
    ...local,
    directory,
    u32le(END_SIGNATURE),
    u16le(0),
    u16le(0),
    u16le(entries.length),
    u16le(entries.length),
    u32le(directory.byteLength),
    u32le(offset),
    u16le(0),
  );
};
