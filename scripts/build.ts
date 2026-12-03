/** Builds dist/extension (load it unpacked) and dist/host/wg-split-host.exe. Each extension entry is its own IIFE so
 *  builds share no chunks; the host is one compiled executable with tcpip's WASM embedded. */

import { cp, mkdir, rm, watch } from "node:fs/promises";

import packageJson from "../package.json";
import { embedTcpipWasm } from "./embed-tcpip-wasm";
import { generateIcons } from "./generate-icons";

const EXTENSION_DIR = "dist/extension";
const HOST_EXECUTABLE = "dist/host/wg-split-host.exe";

const ENTRIES = [
  { entry: "src/extension/background/index.ts", name: "background" },
  { entry: "src/extension/popup/main.tsx", name: "popup" },
  { entry: "src/extension/options/main.tsx", name: "options" },
] as const;

const development = process.argv.includes("--dev") || process.argv.includes("--watch");

const report = (what: string, logs: readonly unknown[]): void => {
  console.error(`build failed: ${what}`);
  for (const message of logs) console.error(String(message));
};

const bundleExtension = async (): Promise<boolean> => {
  let ok = true;

  for (const { entry, name } of ENTRIES) {
    const result = await Bun.build({
      entrypoints: [entry],
      outdir: EXTENSION_DIR,
      throw: false,
      target: "browser",
      format: "iife",
      minify: !development,
      sourcemap: development ? "linked" : "none",
      naming: { entry: `${name}.[ext]` },
      define: { "process.env.NODE_ENV": JSON.stringify(development ? "development" : "production") },
    });

    if (!result.success) {
      ok = false;
      report(entry, result.logs);
    }
  }

  return ok;
};

/** The manifest takes its version from package.json, so the two cannot drift. */
const writeManifest = async (): Promise<void> => {
  const manifest = (await Bun.file("src/extension/manifest.json").json()) as Record<string, unknown>;
  await Bun.write(`${EXTENSION_DIR}/manifest.json`, `${JSON.stringify({ ...manifest, version: packageJson.version }, null, 2)}\n`);
};

const buildExtension = async (): Promise<boolean> => {
  await rm(EXTENSION_DIR, { recursive: true, force: true });
  await mkdir(EXTENSION_DIR, { recursive: true });

  if (!(await bundleExtension())) {
    return false;
  }

  await writeManifest();
  await cp("src/extension/popup/index.html", `${EXTENSION_DIR}/popup.html`);
  await cp("src/extension/options/index.html", `${EXTENSION_DIR}/options.html`);
  await generateIcons(`${EXTENSION_DIR}/icons`);
  return true;
};

const buildHost = async (): Promise<boolean> => {
  await mkdir("dist/host", { recursive: true });
  const result = await Bun.build({
    entrypoints: ["src/host/main.ts"],
    compile: { outfile: HOST_EXECUTABLE },
    plugins: [embedTcpipWasm],
    minify: !development,
    throw: false,
  });

  if (!result.success) {
    report(HOST_EXECUTABLE, result.logs);
  }

  return result.success;
};

const build = async (): Promise<boolean> => (await buildExtension()) && (await buildHost());

const succeeded = await build();
console.log(succeeded ? `built ${EXTENSION_DIR} and ${HOST_EXECUTABLE}` : "build failed");

if (!process.argv.includes("--watch")) {
  process.exit(succeeded ? 0 : 1);
}

console.log("watching src/ for changes");

let rebuilding = false;
let pending = false;

/** Build until nothing new arrived. `pending` defers a mid-build save instead of dropping it; `finally` stops one
 *  failure wedging the watcher. */
const rebuildUntilQuiet = async (): Promise<void> => {
  rebuilding = true;
  try {
    do {
      pending = false;
      // Editors write a file in several syscalls; coalesce the burst into one build.
      await Bun.sleep(120);
      try {
        console.log((await build()) ? "rebuilt" : "rebuild failed");
      } catch (cause) {
        console.error("rebuild failed:", cause);
      }
    } while (pending);
  } finally {
    rebuilding = false;
  }
};

for await (const _event of watch("src", { recursive: true })) {
  if (rebuilding) {
    pending = true;
    continue;
  }
  void rebuildUntilQuiet();
}
