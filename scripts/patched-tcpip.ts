/** tcpip.js 0.4.1 runs with its WebAssembly half rebuilt from patched C sources (see build-tcpip-wasm.ts); the npm
 *  package's JavaScript is used as published. */

import { join } from "node:path";

export const PATCHED_TCPIP_WASM = join(import.meta.dir, "..", "vendor", "tcpip", "tcpip.wasm");
export const TCPIP_PATCH = join(import.meta.dir, "..", "vendor", "tcpip", "tcpip-0.4.1.patch");
