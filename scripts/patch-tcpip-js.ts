/** Makes the changes in patches/tcpip@0.4.1.patch, which bun applies to tcpip's published JavaScript on install:
 *  - a TCP send frees its copy of the data in WebAssembly memory once every byte is queued; it never did;
 *  - a stack gets close(), which stops the timer that otherwise keeps its WebAssembly instance alive;
 *  - a connection lwIP resets or aborts, which the patched tcpip.wasm reports through failed_tcp_connection, fails
 *    its pending connect, read, write and close, and never reaches WebAssembly again: lwIP has already freed it.
 *    Before, such a connection waited forever and later handed the freed pcb back to lwIP.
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

/** Resolves a waiting send or close instead of the acknowledgement lwIP will no longer send. */
const DEAD = -1;

const SEND =
  /send:async (\w)=>\{let (\w)=Number\(this\.copyToMemory\(\1\)\),(\w)=this\.exports\.send_tcp_chunk\((\w),\2,\1\.length\);for\(;\3<\1\.length;\)\{await new Promise\((\w)=>\{this\.#n\.set\(\4,\5\)\}\);let (\w)=\1\.length-\3;\3\+=this\.exports\.send_tcp_chunk\(\4,\2\+\3,\6\)\}\}/g;
const SEND_FREEING = `send:async $1=>{let $2=Number(this.copyToMemory($1));try{let $3=this.exports.send_tcp_chunk($4,$2,$1.length);for(;$3<$1.length;){if(await new Promise($5=>{this.#n.set($4,$5)})<0)throw new Error("tcp connection reset");let $6=$1.length-$3;$3+=this.exports.send_tcp_chunk($4,$2+$3,$6)}}finally{this.exports.free($2)}}`;
/** The waits of #closeConnection and #closeConnectionWrite for room to close in. */
const CLOSE_WAIT = /await new Promise\((\w)=>\{this\.#s\.set\((\w),\1\)\}\)\}\}/g;
const CLOSE_WAIT_ENDING = `if(await new Promise($1=>{this.#s.set($2,$1)})===${DEAD})return}}`;
/** Names the module-level hooks registry of TCP connections, which differs between index.js and index.cjs. */
const CONNECTION_HOOKS = /await ([A-Za-z$]+)\.getInner\(\w\)\.close\(\)\},receive_tcp_chunk/g;
const SENT_IMPORT = "sent_tcp_chunk:(e,t)=>{let r=this.#n.get(e);this.#n.delete(e),r?.(t);let n=this.#s.get(e);this.#s.delete(e),n?.()}";
const failedImport = (hooks: string): string =>
  `,failed_tcp_connection:(e,t)=>{let r=this.#n.get(e);this.#n.delete(e),r?.(${DEAD});let n=this.#s.get(e);this.#s.delete(e),n?.(${DEAD});this.#r.set(e,void 0),this.#r.delete(e);let s=this.#t.get(e);if(!s)return;this.#t.delete(e);let o=new Error("tcp connection failed: lwIP error "+t);${hooks}.setOuter(s,{send:async()=>{throw o},updateReceiveBuffer:()=>{},close:async()=>{},closeWrite:async()=>{}}),${hooks}.getInner(s).fail(o)}`;
const CONNECTION_INNER =
  /([A-Za-z$]+)\.setInner\(this,\{receive:async (\w)=>\{this\.#e\.push\(\2\),this\.#a\(\)\},close:async\(\)=>\{await ([A-Za-z$]+)\(\),this\.#n=!0,this\.#a\(\)\}\}\)/g;
const CONNECTION_INNER_FAILING =
  "$1.setInner(this,{receive:async $2=>{this.#e.push($2),this.#a()},close:async()=>{await $3(),this.#n=!0,this.#a()},fail:e=>{this.#i(e),this.#r?.error(e)}})";
const STACK_END = /createPingSession\(\.\.\.e\)\{return this\.ping\.createSession\(\.\.\.e\)\}\}/g;
const STACK_END_WITH_CLOSE = "createPingSession(...e){return this.ping.createSession(...e)}close(){clearInterval(this.#t)}}";
const TYPE_LAST_MEMBER = "    createPingSession(options: PingSessionOptions): Promise<PingSession>;\n";
const TYPE_CLOSE =
  "    /**\n     * Stops the timer that drives the stack, so a stack that is no longer used can be garbage-collected.\n     */\n    close(): void;\n";

/** Fails unless `pattern` matches exactly `expected` times, so a different tcpip build is never half patched. */
const countOf = (text: string, pattern: RegExp, expected: number, what: string): void => {
  const found = text.match(pattern)?.length ?? 0;

  if (found !== expected) {
    throw new Error(`${what}: expected ${expected} matches, found ${found}`);
  }
};

const replaceExactly = (text: string, pattern: RegExp, replacement: string, expected: number, what: string): string => {
  countOf(text, pattern, expected, what);
  return text.replace(pattern, replacement);
};

const patchBindings = (text: string, file: string): string => {
  countOf(text, CONNECTION_HOOKS, 1, `${file}: TCP connection hooks`);
  const hooks = [...text.matchAll(CONNECTION_HOOKS)][0]?.[1] ?? "";

  if (text.split(SENT_IMPORT).length !== 2) {
    throw new Error(`${file}: sent_tcp_chunk import: expected 1 match`);
  }

  let patched = text.replace(SENT_IMPORT, () => SENT_IMPORT + failedImport(hooks));
  patched = replaceExactly(patched, SEND, SEND_FREEING, 2, `${file}: TCP send`);
  patched = replaceExactly(patched, CLOSE_WAIT, CLOSE_WAIT_ENDING, 2, `${file}: TCP close waits`);
  patched = replaceExactly(patched, CONNECTION_INNER, CONNECTION_INNER_FAILING, 1, `${file}: TCP connection inner hooks`);
  return replaceExactly(patched, STACK_END, STACK_END_WITH_CLOSE, 1, `${file}: stack class end`);
};

for (const file of ["index.js", "index.cjs"]) {
  const path = join(packageFolder, "dist", file);
  await Bun.write(path, patchBindings(await Bun.file(path).text(), file));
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
