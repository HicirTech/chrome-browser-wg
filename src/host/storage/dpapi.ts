/** Windows DPAPI for the current user, bound through bun:ffi: only this Windows account on this machine can decrypt
 *  what it protects. */

import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from "bun:ffi";

import type { DataProtector } from "./profile-store";

const CRYPTPROTECT_UI_FORBIDDEN = 0x1;

/** DATA_BLOB on x64: a 32-bit length, 4 bytes of padding, then the data pointer. */
const DATA_BLOB_BYTES = 16;
const DATA_BLOB_POINTER_OFFSET = 8;

/** Mixed into every blob, so other software running as the same user cannot simply unprotect our file. */
const ENTROPY = new TextEncoder().encode("wg-split profile v1");

const BLOB_CALL = {
  args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
  returns: FFIType.i32,
} as const;

const crypt32 = dlopen("crypt32.dll", { CryptProtectData: BLOB_CALL, CryptUnprotectData: BLOB_CALL });

const kernel32 = dlopen("kernel32.dll", {
  LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
  GetLastError: { args: [], returns: FFIType.u32 },
});

type BlobFunction = typeof crypt32.symbols.CryptProtectData;

/** `data` must stay referenced until the call returns; the blob holds only its address. */
const blobFor = (data: Uint8Array): Uint8Array => {
  const blob = new Uint8Array(DATA_BLOB_BYTES);
  const view = new DataView(blob.buffer);
  view.setUint32(0, data.byteLength, true);
  view.setBigUint64(DATA_BLOB_POINTER_OFFSET, BigInt(ptr(data)), true);
  return blob;
};

const callBlobFunction = (call: BlobFunction, name: string, data: Uint8Array): Uint8Array => {
  if (data.byteLength === 0) {
    throw new Error(`dpapi: ${name} needs data`);
  }

  const input = blobFor(data);
  const entropy = blobFor(ENTROPY);
  const output = new Uint8Array(DATA_BLOB_BYTES);

  if (call(input, null, entropy, null, null, CRYPTPROTECT_UI_FORBIDDEN, output) === 0) {
    throw new Error(`dpapi: ${name} failed with Win32 error ${kernel32.symbols.GetLastError()}`);
  }

  const view = new DataView(output.buffer);
  const length = view.getUint32(0, true);
  const address = Number(view.getBigUint64(DATA_BLOB_POINTER_OFFSET, true)) as Pointer;

  try {
    return new Uint8Array(toArrayBuffer(address, 0, length).slice(0));
  } finally {
    kernel32.symbols.LocalFree(address);
  }
};

export const dpapiProtector: DataProtector = {
  protect: (data) => callBlobFunction(crypt32.symbols.CryptProtectData, "CryptProtectData", data),
  unprotect: (data) => callBlobFunction(crypt32.symbols.CryptUnprotectData, "CryptUnprotectData", data),
};
