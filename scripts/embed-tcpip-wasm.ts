/** Lets tcpip.js find its WASM inside a compiled executable. tcpip reads `new URL("../tcpip.wasm", import.meta.url)`
 *  from disk, which does not exist inside `bun build --compile`, and Bun 1.4 on Windows cannot open embedded files
 *  through node:fs either. So at build time the load call is replaced by a Response over the embedded file, which
 *  `Bun.file` can read. tcpip's own README describes the same class of bundler workaround for Vite. The file embedded
 *  is the patched build in vendor/tcpip, whatever node_modules holds. */

import type { BunPlugin } from "bun";

import { PATCHED_TCPIP_WASM } from "./patched-tcpip";

const WASM_LOAD_CALL = /\b[\w$]+\(new URL\("\.\.\/tcpip\.wasm",import\.meta\.url\),"application\/wasm"\)/;
const EMBEDDED_RESPONSE = 'new Response(Bun.file(__tcpipWasm),{headers:{"Content-Type":"application/wasm"}})';

export const embedTcpipWasm: BunPlugin = {
  name: "embed-tcpip-wasm",
  setup(build) {
    build.onLoad({ filter: /tcpip[\\/]dist[\\/]index\.js$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();

      if (!WASM_LOAD_CALL.test(source)) {
        throw new Error("embed-tcpip-wasm: tcpip no longer loads its WASM the expected way; revisit this plugin");
      }

      const embedded = source.replace(WASM_LOAD_CALL, EMBEDDED_RESPONSE);
      const wasmPath = JSON.stringify(PATCHED_TCPIP_WASM.replaceAll("\\", "/"));
      return { contents: `import __tcpipWasm from ${wasmPath} with { type: "file" };\n${embedded}`, loader: "js" };
    });
  },
};
