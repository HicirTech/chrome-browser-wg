/** Makes the changes in patches/tcpip@0.4.1.patch, which bun applies to tcpip's published JavaScript on install:
 *  - a TCP send frees its copy of the data in WebAssembly memory once every byte is queued; it never did;
 *  - a stack gets close(), which stops the timer that otherwise keeps its WebAssembly instance alive;
 *  - a connection lets go of its pcb for good when it closes, when lwIP resets or aborts it (reported through
 *    failed_tcp_connection by the patched tcpip.wasm), and when lwIP finishes a close our side began: its pending
 *    connect, read, write and close end, and nothing reaches WebAssembly about that pcb again. lwIP frees a pcb in
 *    tcp_close or later on its own and reuses the memory for the next connection, so a call that arrives afterwards
 *    corrupts lwIP's pcb lists; before, closing a connection that still had unread data did exactly that;
 *  - a close that lwIP completes after our side shut down writing ends the readable after the data already received,
 *    instead of failing it and dropping that data;
 *  - a connection attempt fails at once when lwIP has no free pcb, instead of waiting forever;
 *  - a TCP send waits for lwIP's acknowledgement only while data of its connection is in flight: when the patched
 *    tcpip.wasm reports lwIP out of segments (ERR_MEM) it offers the data again shortly, where it used to wait forever.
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
/** lwIP's ERR_CLSD: the connection closed normally after our side shut down writing. */
const ERR_CLSD = -15;

/** A send, with the connection object it belongs to (the first group). */
const SEND =
  /let (\w)=new (\w+);([A-Za-z$]+)\.setOuter\(\1,\{send:async (\w)=>\{let (\w)=Number\(this\.copyToMemory\(\4\)\),(\w)=this\.exports\.send_tcp_chunk\((\w),\5,\4\.length\);for\(;\6<\4\.length;\)\{await new Promise\((\w)=>\{this\.#n\.set\(\7,\8\)\}\);let (\w)=\4\.length-\6;\6\+=this\.exports\.send_tcp_chunk\(\7,\5\+\6,\9\)\}\}/g;
/** lwIP's ERR_MEM from send_tcp_chunk: nothing was queued and nothing of the connection is in flight, because lwIP is
 *  out of the segments all connections share, so no acknowledgement will come to say when to offer the data again. */
const ERR_MEM = -1;
/** How long a send waits after ERR_MEM before offering its data again. */
const SEND_RETRY_MS = 10;
/** Frees its copy of the data, and stops once its connection has let go of the pcb: after a wait the pcb can belong to
 *  a newer connection. It waits for an acknowledgement only while data is in flight, retries after ERR_MEM and fails
 *  on any other lwIP error. */
const SEND_GUARDED = `let $1=new $2;$3.setOuter($1,{send:async $4=>{let $5=Number(this.copyToMemory($4));try{for(let $6=0;$6<$4.length;){let $9=this.exports.send_tcp_chunk($7,$5+$6,$4.length-$6);if($9>0){$6+=$9;continue}if($9<${ERR_MEM})throw new Error("tcp send failed: lwIP error "+$9);if(await new Promise($8=>{$9<0?setTimeout($8,${SEND_RETRY_MS},0):this.#n.set($7,$8)})<0||this.#t.get($7)!==$1)throw new Error("tcp connection reset")}}finally{this.exports.free($5)}}`;
/** The waits of #closeConnection and #closeConnectionWrite for room to close in. */
const CLOSE_WAIT = /await new Promise\((\w)=>\{this\.#s\.set\((\w),\1\)\}\)\}\}/g;
const CLOSE_WAIT_ENDING = `if(await new Promise($1=>{this.#s.set($2,$1)})===${DEAD})return}}`;
/** A connection's close: it lets go of the pcb before lwIP can free it, then closes. */
const OUTER_CLOSE =
  /updateReceiveBuffer:(\w)=>\{this\.exports\.update_tcp_receive_buffer\((\w),\1\)\},close:async\(\)=>\{await this\.#a\(\2\)\},closeWrite:async\(\)=>\{await this\.#c\(\2\)\}\}\),this\.#t\.set\(\2,(\w)\)/g;
const OUTER_CLOSE_LETTING_GO =
  "updateReceiveBuffer:$1=>{this.exports.update_tcp_receive_buffer($2,$1)},close:async()=>{if(this.#t.get($2)!==$3)return;this.#forget($2,null);this.exports.close_tcp_connection($2)},closeWrite:async()=>{await this.#c($2)}}),this.#t.set($2,$3)";
/** The start of the TCP bindings' close loop, before which #forget is added. */
const CLOSE_LOOP = /async#a\((\w)\)\{for\(;;\)\{let (\w)=this\.exports\.close_tcp_connection\(\1\);/g;
const CONNECT = /let (\w)=this\.exports\.create_tcp_connection\((\w),(\w)\.port\);let (\w)=await this\.#r\.wait\(\1\);/g;
const CONNECT_CHECKED =
  'let $1=this.exports.create_tcp_connection($2,$3.port);if($1===0)throw new Error("tcp failed to connect: lwIP has no free pcb");let $4=await this.#r.wait($1);';
/** Names the module-level hooks registry of TCP connections, which differs between index.js and index.cjs. */
const CONNECTION_HOOKS = /await ([A-Za-z$]+)\.getInner\(\w\)\.close\(\)\},receive_tcp_chunk/g;
const SENT_IMPORT = "sent_tcp_chunk:(e,t)=>{let r=this.#n.get(e);this.#n.delete(e),r?.(t);let n=this.#s.get(e);this.#s.delete(e),n?.()}";
const FAILED_IMPORT = `,failed_tcp_connection:(e,t)=>{this.#forget(e,t===${ERR_CLSD}?null:new Error("tcp connection failed: lwIP error "+t))}`;
/** Lets go of pcb e: ends its pending connect, send and close, and leaves its connection unable to reach the pcb.
 *  With an error, the connection fails too; without one, its readable still ends after the data it holds. */
const forgetMethod = (hooks: string): string =>
  `#forget(e,o){let r=this.#n.get(e);this.#n.delete(e),r?.(${DEAD});let n=this.#s.get(e);this.#s.delete(e),n?.(${DEAD});this.#r.set(e,void 0),this.#r.delete(e);let s=this.#t.get(e);if(!s)return;this.#t.delete(e);let c=o??new Error("tcp connection closed");${hooks}.setOuter(s,{send:async()=>{throw c},updateReceiveBuffer:()=>{},close:async()=>{},closeWrite:async()=>{}}),o&&${hooks}.getInner(s).fail(o)}`;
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

  let patched = text.replace(SENT_IMPORT, () => SENT_IMPORT + FAILED_IMPORT);
  countOf(patched, CLOSE_LOOP, 1, `${file}: TCP close loop`);
  patched = patched.replace(CLOSE_LOOP, (loop) => forgetMethod(hooks) + loop);
  patched = replaceExactly(patched, SEND, SEND_GUARDED, 2, `${file}: TCP send`);
  patched = replaceExactly(patched, OUTER_CLOSE, OUTER_CLOSE_LETTING_GO, 2, `${file}: TCP connection close`);
  patched = replaceExactly(patched, CONNECT, CONNECT_CHECKED, 1, `${file}: TCP connect`);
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
