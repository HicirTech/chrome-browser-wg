import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { zip, type ZipEntry } from "../../scripts/zip";

// Expected values come from Windows' own tar.exe (libarchive's bsdtar), which unpacks the archive independently.
const TAR = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

const ENTRIES: readonly ZipEntry[] = [
  { name: "manifest.json", data: new TextEncoder().encode('{ "name": "WG Split" }\n'.repeat(40)) },
  { name: "icons/icon-16.png", data: new Uint8Array(randomBytes(300)) },
  { name: "empty.txt", data: new Uint8Array(0) },
];

describe("zip", () => {
  test.if(process.platform === "win32")("unpacks with Windows tar to the same files, compressed or stored", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wg-split-zip-"));

    try {
      await writeFile(join(directory, "test.zip"), zip(ENTRIES));
      const child = Bun.spawn([TAR, "-xf", "test.zip"], { cwd: directory, stdout: "ignore", stderr: "ignore" });
      expect(await child.exited).toBe(0);

      for (const entry of ENTRIES) {
        const unpacked = new Uint8Array(await readFile(join(directory, ...entry.name.split("/"))));
        expect({ name: entry.name, data: unpacked }).toEqual({ name: entry.name, data: new Uint8Array(entry.data) });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("writes the same bytes for the same entries", () => {
    expect(zip(ENTRIES)).toEqual(zip(ENTRIES));
  });

  test("refuses a Windows path as an entry name", () => {
    expect(() => zip([{ name: "icons\\icon-16.png", data: new Uint8Array(1) }])).toThrow("without backslashes");
  });
});
