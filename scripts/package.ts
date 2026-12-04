/** Packs a release from what `bun run build` wrote: the extension signed as a CRX, and a zip for Windows holding the
 *  host, that CRX, and install.cmd and uninstall.cmd to double-click.
 *
 *    bun scripts/package.ts --key <the extension's private key, PEM>
 *
 *  The key must be the one whose public half is the `key` in src/extension/manifest.json: the browser derives the
 *  extension ID from the key that signed the CRX, and the host accepts only EXTENSION_ID. */

import { createHash, createPrivateKey } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";

import packageJson from "../package.json";
import { CRX_FILE, EXECUTABLE_FILE } from "../src/host/install/layout";
import { EXTENSION_ID } from "../src/shared/extension-id";
import { extensionIdOfPrivateKey, packCrx } from "./crx";
import { zip, type ZipEntry } from "./zip";

const ROOT = join(import.meta.dir, "..");
const EXTENSION_DIR = join(ROOT, "dist", "extension");
const HOST_EXECUTABLE = join(ROOT, "dist", "host", EXECUTABLE_FILE);
const RELEASE_DIR = join(ROOT, "release");

/** Started from Explorer, so --pause keeps the window open until the result has been read. */
const LAUNCHERS: Readonly<Record<string, string>> = {
  "install.cmd": `@echo off\r\n"%~dp0${EXECUTABLE_FILE}" install --pause\r\n`,
  "uninstall.cmd": `@echo off\r\n"%~dp0${EXECUTABLE_FILE}" uninstall --pause\r\n`,
};

const fail = (message: string, exitCode: number): never => {
  console.error(message);
  process.exit(exitCode);
};

const listFiles = async (directory: string): Promise<string[]> => {
  const found: string[] = [];

  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    found.push(...(item.isDirectory() ? await listFiles(path) : [path]));
  }

  return found.sort();
};

/** Zip entries for every file under `directory`, named relative to it with forward slashes. */
const entriesOf = async (directory: string): Promise<ZipEntry[]> =>
  Promise.all(
    (await listFiles(directory)).map(async (path) => ({
      name: relative(directory, path).split(sep).join("/"),
      data: new Uint8Array(await readFile(path)),
    })),
  );

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const { values } = parseArgs({ options: { key: { type: "string" } }, strict: true });
const keyPath = values.key ?? fail("usage: bun scripts/package.ts --key <the extension's private key, PEM>", 64);

const privateKey = createPrivateKey(await readFile(keyPath));
const keyId = extensionIdOfPrivateKey(privateKey);

if (keyId !== EXTENSION_ID) {
  fail(`${keyPath} signs extension ${keyId}, but the host accepts only ${EXTENSION_ID}`, 2);
}

const builtManifest = Bun.file(join(EXTENSION_DIR, "manifest.json"));

if (!(await builtManifest.exists()) || !(await Bun.file(HOST_EXECUTABLE).exists())) {
  fail("dist/ is incomplete: run `bun run build` first", 2);
}

const builtVersion = ((await builtManifest.json()) as { version?: string }).version;

if (builtVersion !== packageJson.version) {
  fail(`dist/extension is version ${builtVersion}, package.json ${packageJson.version}: run \`bun run build\``, 2);
}

const name = `wg-split-${packageJson.version}`;
const folder = join(RELEASE_DIR, name);
await rm(RELEASE_DIR, { recursive: true, force: true });
await mkdir(folder, { recursive: true });

const crx = packCrx(zip(await entriesOf(EXTENSION_DIR)), privateKey);
await writeFile(join(folder, CRX_FILE), crx);
await copyFile(HOST_EXECUTABLE, join(folder, EXECUTABLE_FILE));

for (const [file, text] of Object.entries(LAUNCHERS)) {
  await writeFile(join(folder, file), text);
}

const archiveName = `${name}-windows-x64.zip`;
const archive = zip(await entriesOf(folder));
const digest = sha256(archive);
await writeFile(join(RELEASE_DIR, archiveName), archive);
await writeFile(join(RELEASE_DIR, `${archiveName}.sha256`), `${digest}  ${archiveName}\n`);

console.log(`extension ${EXTENSION_ID} ${packageJson.version}: ${CRX_FILE} ${crx.byteLength} bytes, sha256 ${sha256(crx)}`);
console.log(`${relative(ROOT, join(RELEASE_DIR, archiveName))}: ${archive.byteLength} bytes, sha256 ${digest}`);
