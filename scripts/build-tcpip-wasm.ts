/** Rebuilds vendor/tcpip/tcpip.wasm: the WebAssembly half of tcpip.js 0.4.1 (lwIP 2.2.0 plus tcpip.js's C bindings)
 *  with vendor/tcpip/tcpip-0.4.1.patch applied, compiled the way tcpip.js's Makefile does, without make.
 *
 *    bun scripts/build-tcpip-wasm.ts --wasi-sdk <WASI SDK 34 folder> [--work <folder>]
 *
 *  The work folder keeps the two source checkouts and the object files; the first run clones them with git. */

import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { PATCHED_TCPIP_WASM, TCPIP_PATCH } from "./patched-tcpip";

const TCPIP_REPOSITORY = "https://github.com/chipmk/tcpip.js";
/** The release commit of tcpip 0.4.1, the version package.json pins. */
const TCPIP_COMMIT = "e3fd77a91f0f9e4b5028f03aac9a43b1a994ac08";
const LWIP_REPOSITORY = "https://github.com/lwip-tcpip/lwip";
const LWIP_TAG = "STABLE-2_2_0_RELEASE";
const LWIP_COMMIT = "0a0452b2c39bdd91e252aef045c115f88f6ca773";
/** tcpip.js's Makefile says wasm32-wasi, the name WASI SDK 34 no longer accepts for the same ABI. */
const TARGET = "wasm32-wasip1";
const CFLAGS = ["-Oz", "-Wall", "-std=c11"];
const LDFLAGS = ["-Wl,--gc-sections,--strip-all,--export=malloc,--export=free,--allow-undefined", "-mexec-model=reactor"];
const LWIP_FILE_LISTS = ["COREFILES", "CORE4FILES", "NETIFFILES"];
const PARALLEL_COMPILES = 8;
/** The patch has LF line endings; Git for Windows would otherwise check the sources out with CRLF. */
const GIT_LF = ["-c", "core.autocrlf=false"];

export interface TcpipWasmBuild {
  readonly wasiSdk: string;
  readonly work: string;
  /** Null builds the upstream sources unchanged, to compare a toolchain against the npm release. */
  readonly patch: string | null;
  readonly output: string;
}

export const run = async (command: readonly string[]): Promise<string> => {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} exited with ${exitCode}\n${stderr || stdout}`);
  }

  return stdout;
};

const isCheckout = (folder: string): Promise<boolean> => Bun.file(join(folder, ".git", "HEAD")).exists();

const prepareTcpip = async (folder: string, patch: string | null): Promise<void> => {
  if (!(await isCheckout(folder))) {
    await run(["git", ...GIT_LF, "clone", "--quiet", TCPIP_REPOSITORY, folder]);
  }

  await run(["git", ...GIT_LF, "-C", folder, "checkout", "--quiet", "--force", "--detach", TCPIP_COMMIT]);

  if (patch !== null) {
    await run(["git", ...GIT_LF, "-C", folder, "apply", "--whitespace=error-all", patch]);
  }
};

const prepareLwip = async (folder: string): Promise<void> => {
  if (!(await isCheckout(folder))) {
    await run(["git", ...GIT_LF, "clone", "--quiet", "--depth", "1", "--branch", LWIP_TAG, LWIP_REPOSITORY, folder]);
  }

  const head = (await run(["git", "-C", folder, "rev-parse", "HEAD"])).trim();

  if (head !== LWIP_COMMIT) {
    throw new Error(`${folder} is at ${head}, not ${LWIP_TAG} (${LWIP_COMMIT})`);
  }
};

/** Reads `NAME=$(VARIABLE)/a.c $(VARIABLE)/b.c` lists, with line continuations, out of a Makefile fragment. */
const readFileLists = async (makefile: string, names: readonly string[], variable: string, root: string): Promise<string[]> => {
  const lines = (await Bun.file(makefile).text()).replace(/\\\r?\n/g, " ").split(/\r?\n/);

  return names.flatMap((name) => {
    const line = lines.find((candidate) => new RegExp(`^${name}\\s*=`).test(candidate));

    if (line === undefined) {
      throw new Error(`${makefile} defines no ${name}`);
    }

    return line
      .slice(line.indexOf("=") + 1)
      .trim()
      .split(/\s+/)
      .map((file) => file.replace(`$(${variable})`, root));
  });
};

const compileAll = async (clang: string, sources: readonly string[], objects: string, includes: readonly string[]): Promise<string[]> => {
  const pending = sources.map((source, index) => ({ source, object: join(objects, `${index}.o`) }));
  const queue = [...pending];

  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      await run([clang, `--target=${TARGET}`, ...includes.map((include) => `-I${include}`), ...CFLAGS, "-c", next.source, "-o", next.object]);
    }
  };

  await Promise.all(Array.from({ length: PARALLEL_COMPILES }, worker));
  return pending.map(({ object }) => object);
};

export const buildTcpipWasm = async ({ wasiSdk, work, patch, output }: TcpipWasmBuild): Promise<Uint8Array> => {
  const clang = join(wasiSdk, "bin", "clang.exe");
  const archiver = join(wasiSdk, "bin", "llvm-ar.exe");
  const tcpipFolder = join(work, "tcpip.js");
  const lwipFolder = join(work, "lwip");
  const bindings = join(tcpipFolder, "packages", "tcpip", "wasm");
  const lwipSources = join(lwipFolder, "src");
  const objects = join(work, "objects");

  if (!(await Bun.file(clang).exists())) {
    throw new Error(`no clang.exe in ${wasiSdk}\\bin; pass the folder WASI SDK 34 was extracted to`);
  }

  await prepareTcpip(tcpipFolder, patch);
  await prepareLwip(lwipFolder);
  await rm(objects, { recursive: true, force: true });
  await mkdir(join(objects, "lwip"), { recursive: true });
  await mkdir(join(objects, "bindings"), { recursive: true });

  const includes = [join(lwipSources, "include"), join(bindings, "include")];
  const lwipFiles = await readFileLists(join(lwipSources, "Filelists.mk"), LWIP_FILE_LISTS, "LWIPDIR", lwipSources);
  const bindingFiles = await readFileLists(join(bindings, "Filelists.mk"), ["SRC_FILES"], "SRC_DIR", bindings);
  const lwipObjects = await compileAll(clang, lwipFiles, join(objects, "lwip"), includes);
  const bindingObjects = await compileAll(clang, bindingFiles, join(objects, "bindings"), includes);
  const library = join(objects, "liblwip.a");

  await run([archiver, "rcs", library, ...lwipObjects]);
  await mkdir(dirname(output), { recursive: true });
  await run([clang, `--target=${TARGET}`, ...LDFLAGS, "-o", output, ...bindingObjects, library]);
  return new Uint8Array(await Bun.file(output).arrayBuffer());
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: { "wasi-sdk": { type: "string" }, work: { type: "string" } },
    strict: true,
  });
  const wasiSdk = values["wasi-sdk"] ?? process.env.WASI_SDK_PATH;

  if (wasiSdk === undefined) {
    console.error("usage: bun scripts/build-tcpip-wasm.ts --wasi-sdk <WASI SDK 34 folder> [--work <folder>]");
    process.exit(64);
  }

  const wasm = await buildTcpipWasm({
    wasiSdk,
    work: values.work ?? join(tmpdir(), "wg-split-tcpip-build"),
    patch: TCPIP_PATCH,
    output: PATCHED_TCPIP_WASM,
  });
  const sha256 = createHash("sha256").update(wasm).digest("hex");
  console.log(`wrote ${PATCHED_TCPIP_WASM}: ${wasm.byteLength} bytes, sha256 ${sha256}`);
}
