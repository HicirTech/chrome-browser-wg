/** Makes the changes in patches/tcpip@0.4.1.patch, which bun applies to tcpip's published JavaScript on install:
 *  - a TCP send frees its copy of the data in WebAssembly memory once every byte is queued; it never did;
 *  - a stack gets close(), which stops the timer that otherwise keeps its WebAssembly instance alive.
 *
 *  To regenerate the patch from the published package (on a local disk: bun cannot replace bun.lock on an SMB share),
 *  remove tcpip from patchedDependencies, then run:
 *    bun patch tcpip --ignore-scripts
 *    bun scripts/patch-tcpip-js.ts node_modules/tcpip
 *    bun patch --commit node_modules/tcpip --ignore-scripts */

import { join } from "node:path";

const packageFolder = process.argv[2];

if (packageFolder === undefined) {
  console.error("usage: bun scripts/patch-tcpip-js.ts <tcpip package folder>");
  process.exit(64);
}

const SEND =
  /send:async (\w)=>\{let (\w)=Number\(this\.copyToMemory\(\1\)\),(\w)=this\.exports\.send_tcp_chunk\((\w),\2,\1\.length\);for\(;\3<\1\.length;\)\{await new Promise\((\w)=>\{this\.#n\.set\(\4,\5\)\}\);let (\w)=\1\.length-\3;\3\+=this\.exports\.send_tcp_chunk\(\4,\2\+\3,\6\)\}\}/g;
const SEND_FREEING =
  "send:async $1=>{let $2=Number(this.copyToMemory($1));try{let $3=this.exports.send_tcp_chunk($4,$2,$1.length);for(;$3<$1.length;){await new Promise($5=>{this.#n.set($4,$5)});let $6=$1.length-$3;$3+=this.exports.send_tcp_chunk($4,$2+$3,$6)}}finally{this.exports.free($2)}}";
const STACK_END = /createPingSession\(\.\.\.e\)\{return this\.ping\.createSession\(\.\.\.e\)\}\}/g;
const STACK_END_WITH_CLOSE = "createPingSession(...e){return this.ping.createSession(...e)}close(){clearInterval(this.#t)}}";
const TYPE_LAST_MEMBER = "    createPingSession(options: PingSessionOptions): Promise<PingSession>;\n";
const TYPE_CLOSE =
  "    /**\n     * Stops the timer that drives the stack, so a stack that is no longer used can be garbage-collected.\n     */\n    close(): void;\n";

/** Fails unless `pattern` matches exactly `expected` times, so a different tcpip build is never half patched. */
const replaceExactly = (text: string, pattern: RegExp, replacement: string, expected: number, what: string): string => {
  const found = text.match(pattern)?.length ?? 0;

  if (found !== expected) {
    throw new Error(`${what}: expected ${expected} matches, found ${found}`);
  }

  return text.replace(pattern, replacement);
};

for (const file of ["index.js", "index.cjs"]) {
  const path = join(packageFolder, "dist", file);
  const text = await Bun.file(path).text();
  const freeing = replaceExactly(text, SEND, SEND_FREEING, 2, `${file}: TCP send`);
  await Bun.write(path, replaceExactly(freeing, STACK_END, STACK_END_WITH_CLOSE, 1, `${file}: stack class end`));
}

for (const file of ["types.d.ts", "types.d.cts"]) {
  const path = join(packageFolder, "dist", file);
  const text = await Bun.file(path).text();

  if (text.split(TYPE_LAST_MEMBER).length !== 2) {
    throw new Error(`${file}: NetworkStack: expected 1 match`);
  }

  await Bun.write(path, text.replace(TYPE_LAST_MEMBER, TYPE_LAST_MEMBER + TYPE_CLOSE));
}

console.log(`patched ${packageFolder}`);
