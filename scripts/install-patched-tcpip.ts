/** Runs after `bun install`: puts the patched tcpip.wasm where tcpip.js loads it from, so tests and development runs
 *  use what the compiled host embeds. */

import { rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { PATCHED_TCPIP_WASM } from "./patched-tcpip";

const projectRoot = join(import.meta.dir, "..");
const installed = join(dirname(Bun.resolveSync("tcpip", projectRoot)), "..", "tcpip.wasm");

// The installed file can be a hard link into Bun's global cache, which must not change with it.
await rm(installed, { force: true });
await Bun.write(installed, Bun.file(PATCHED_TCPIP_WASM));
console.log(`installed the patched tcpip.wasm at ${relative(projectRoot, installed)}`);
