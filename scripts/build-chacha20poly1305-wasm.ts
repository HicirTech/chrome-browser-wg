/** Rebuilds src/host/wireguard/chacha20poly1305.wasm from chacha20poly1305.c next to it, with WASI SDK's clang and
 *  no C library:
 *
 *    bun scripts/build-chacha20poly1305-wasm.ts --wasi-sdk <WASI SDK 34 folder> */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { run } from "./build-tcpip-wasm";

const SOURCE = join(import.meta.dir, "..", "src", "host", "wireguard", "chacha20poly1305.c");
const OUTPUT = join(import.meta.dir, "..", "src", "host", "wireguard", "chacha20poly1305.wasm");
/** No SIMD: ChaCha20 over four blocks in SIMD lanes ran slower in Bun than one block at a time. Bulk memory lets the
 *  compiler copy and clear memory without a C library; JavaScript keeps its data above the exported __heap_base. */
const FLAGS = [
  "--target=wasm32",
  "-O3",
  "-ffreestanding",
  "-mbulk-memory",
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-nostdlib",
  "-Wl,--no-entry,--export=__heap_base,--strip-all",
];

const { values } = parseArgs({ options: { "wasi-sdk": { type: "string" } }, strict: true });
const wasiSdk = values["wasi-sdk"] ?? process.env.WASI_SDK_PATH;

if (wasiSdk === undefined) {
  console.error("usage: bun scripts/build-chacha20poly1305-wasm.ts --wasi-sdk <WASI SDK 34 folder>");
  process.exit(64);
}

await run([join(wasiSdk, "bin", "clang.exe"), ...FLAGS, "-o", OUTPUT, SOURCE]);
const wasm = new Uint8Array(await Bun.file(OUTPUT).arrayBuffer());
const sha256 = createHash("sha256").update(wasm).digest("hex");
console.log(`wrote ${OUTPUT}: ${wasm.byteLength} bytes, sha256 ${sha256}`);
