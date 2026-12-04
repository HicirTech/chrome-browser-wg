import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandLineArgument } from "../../src/host/windows/elevation";
import { quote, runPowerShell } from "../../src/host/windows/powershell";
import { windowsRegistry } from "../../src/host/windows/registry";

// Runs against the real registry under a key of its own in HKCU, deleted afterwards. Expected values are what the test
// wrote, read back through PowerShell.

const ROOT = `HKCU\\Software\\wg-split-tests\\${randomUUID()}`;
/** Characters a console code page loses, quotes reg.exe's command line must carry, a trailing backslash. */
const AWKWARD = 'file:///C:/测试 é/"quoted" path\\';

describe.if(process.platform === "win32")("windowsRegistry", () => {
  afterAll(async () => {
    await windowsRegistry.deleteKey(ROOT);
    await windowsRegistry.deleteKey("HKCU\\Software\\wg-split-tests");
  });

  test("reads back strings exactly, the default value, an unexpanded string, other kinds and subkeys", async () => {
    await windowsRegistry.setString(ROOT, "1", AWKWARD);
    await windowsRegistry.setString(ROOT, "", "default");
    await windowsRegistry.setString(ROOT, "expand", "%SystemRoot%\\x", "ExpandString");
    await windowsRegistry.setDword(ROOT, "number", 7);
    await windowsRegistry.setString(`${ROOT}\\child`, "x", "y");

    const read = await windowsRegistry.read([ROOT, `${ROOT}\\missing`]);

    expect([...read.keys()]).toEqual([ROOT]);
    expect(read.get(ROOT)).toEqual({
      subkeyCount: 1,
      values: new Map([
        ["1", { kind: "String", data: AWKWARD }],
        ["", { kind: "String", data: "default" }],
        ["expand", { kind: "ExpandString", data: "%SystemRoot%\\x" }],
        ["number", { kind: "Other" }],
      ]),
    });
  });

  test("deletes values and keys, and deleting what is gone is no error", async () => {
    await windowsRegistry.setString(`${ROOT}\\gone`, "1", "x");

    await windowsRegistry.deleteValue(`${ROOT}\\gone`, "1");
    await windowsRegistry.deleteValue(`${ROOT}\\gone`, "1");
    const afterValue = await windowsRegistry.read([`${ROOT}\\gone`]);
    await windowsRegistry.deleteKey(`${ROOT}\\gone`);
    await windowsRegistry.deleteKey(`${ROOT}\\gone`);

    expect(afterValue.get(`${ROOT}\\gone`)?.values).toEqual(new Map());
    expect(await windowsRegistry.read([`${ROOT}\\gone`])).toEqual(new Map());
  });
});

describe.if(process.platform === "win32")("runPowerShell", () => {
  test("passes a quoted value through untouched and prints UTF-8", async () => {
    const value = `it's "$HOME" \`n 隧道 \\`;

    const result = await runPowerShell(`Write-Output ${quote(value)}`, 30 * 1000);

    expect({ exitCode: result.exitCode, stdout: result.stdout.trim() }).toEqual({ exitCode: 0, stdout: value });
  });
});

const POLL_MS = 100;

const fileAppears = async (path: string, withinMs: number): Promise<boolean> => {
  const deadline = Date.now() + withinMs;

  while (Date.now() < deadline) {
    if (await Bun.file(path).exists()) {
      return true;
    }

    await Bun.sleep(POLL_MS);
  }

  return Bun.file(path).exists();
};

describe.if(process.platform === "win32")("startPowerShell", () => {
  // Uninstall relies on this to delete the install folder once the uninstaller, which runs from it, has exited.
  test("keeps the script running after the process that started it has exited", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wg-split-start-"));
    const marker = join(directory, "done.txt");

    try {
      const starter = Bun.spawn([process.execPath, join(import.meta.dir, "..", "fakes", "start-powershell.ts"), marker]);

      expect(await starter.exited).toBe(0);
      expect(await fileAppears(marker, 20 * 1000)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30 * 1000);
});

describe("commandLineArgument", () => {
  // Expected values follow Microsoft's rules for splitting a command line ("Parsing C++ command-line arguments").
  test.each([
    ["install", "install"],
    ["C:\\Users\\A B\\result.json", '"C:\\Users\\A B\\result.json"'],
    ['say "hi"', '"say \\"hi\\""'],
    ["C:\\A B\\", '"C:\\A B\\\\"'],
    ["", '""'],
  ])("quotes %p as %p", (argument, expected) => {
    expect(commandLineArgument(argument)).toBe(expected);
  });
});
