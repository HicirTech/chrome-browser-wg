/** The Windows registry in its 64-bit view, keys written as reg.exe takes them: `HKLM\SOFTWARE\...` or `HKCU\...`.
 *  PowerShell reads, because `reg query` prints in the console's code page and loses characters outside it; reg.exe
 *  writes and deletes. */

import { join } from "node:path";

import { quote, runPowerShell } from "./powershell";

const REG_TIMEOUT_MS = 10 * 1000;
const READ_TIMEOUT_MS = 30 * 1000;

export type StringKind = "String" | "ExpandString";

/** String values keep their data; other kinds only need telling apart. */
export type RegistryValue = { readonly kind: StringKind; readonly data: string } | { readonly kind: "Other" };

export interface RegistryKey {
  /** By value name; "" is the key's default value. */
  readonly values: ReadonlyMap<string, RegistryValue>;
  readonly subkeyCount: number;
}

export interface Registry {
  /** The keys that exist, by the path asked for. */
  readonly read: (keys: readonly string[]) => Promise<ReadonlyMap<string, RegistryKey>>;
  /** Creates the key and its parents as needed. */
  readonly setString: (key: string, name: string, data: string, kind?: StringKind) => Promise<void>;
  readonly setDword: (key: string, name: string, data: number) => Promise<void>;
  /** Does nothing for a value or key that does not exist. */
  readonly deleteValue: (key: string, name: string) => Promise<void>;
  /** Deletes the key with its subkeys; does nothing if it does not exist. */
  readonly deleteKey: (key: string) => Promise<void>;
}

const HIVES: Readonly<Record<string, string>> = { HKLM: "HKEY_LOCAL_MACHINE", HKCU: "HKEY_CURRENT_USER" };

const REG_TYPES: Readonly<Record<StringKind, string>> = { String: "REG_SZ", ExpandString: "REG_EXPAND_SZ" };

const providerPath = (key: string): string => {
  const separator = key.indexOf("\\");
  const hive = HIVES[key.slice(0, separator).toUpperCase()];

  if (separator < 0 || hive === undefined) {
    throw new Error(`registry: ${key} must start with HKLM\\ or HKCU\\`);
  }

  return `Registry::${hive}${key.slice(separator)}`;
};

const regExecutable = (): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");

/** reg.exe's exit code. */
export const runReg = (args: readonly string[]): Promise<number> =>
  Bun.spawn([regExecutable(), ...args, "/reg:64"], { stdout: "ignore", stderr: "ignore", timeout: REG_TIMEOUT_MS })
    .exited;

const valueArguments = (name: string): string[] => (name === "" ? ["/ve"] : ["/v", name]);

const requireReg = async (args: readonly string[]): Promise<void> => {
  const exitCode = await runReg(args);

  if (exitCode !== 0) {
    throw new Error(`reg ${args.slice(0, 2).join(" ")} failed with exit code ${exitCode}`);
  }
};

/** reg delete fails for what is not there; only something that is still there afterwards is an error. */
const deleteIfPresent = async (target: readonly string[]): Promise<void> => {
  if ((await runReg(["delete", ...target, "/f"])) !== 0 && (await runReg(["query", ...target])) === 0) {
    throw new Error(`reg delete ${target.join(" ")} failed`);
  }
};

interface ReadKeyJson {
  readonly subkeyCount: number;
  readonly values: readonly { readonly name: string; readonly kind: string; readonly data: string | null }[];
}

const readScript = (paths: readonly string[]): string =>
  [
    "$result = [ordered]@{}",
    `foreach ($path in @(${paths.map(quote).join(", ")})) {`,
    "  $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue",
    "  if ($null -eq $key) { continue }",
    "  $values = @(foreach ($name in $key.GetValueNames()) {",
    "    $kind = [string]$key.GetValueKind($name)",
    "    $data = $null",
    "    if ($kind -eq 'String' -or $kind -eq 'ExpandString') {",
    "      $data = [string]$key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')",
    "    }",
    "    [ordered]@{ name = $name; kind = $kind; data = $data }",
    "  })",
    "  $result[$path] = [ordered]@{ subkeyCount = $key.SubKeyCount; values = $values }",
    "}",
    "ConvertTo-Json -InputObject $result -Depth 4 -Compress",
  ].join("\n");

const toValue = ({ kind, data }: ReadKeyJson["values"][number]): RegistryValue =>
  (kind === "String" || kind === "ExpandString") && data !== null ? { kind, data } : { kind: "Other" };

export const windowsRegistry: Registry = {
  read: async (keys) => {
    const paths = keys.map(providerPath);
    const result = await runPowerShell(readScript(paths), READ_TIMEOUT_MS);

    if (result.exitCode !== 0) {
      throw new Error(`reading the registry failed: ${result.stderr.trim()}`);
    }

    const parsed = JSON.parse(result.stdout) as Record<string, ReadKeyJson | undefined>;
    const found = new Map<string, RegistryKey>();

    keys.forEach((key, index) => {
      const entry = parsed[paths[index] ?? ""];

      if (entry !== undefined) {
        found.set(key, {
          subkeyCount: entry.subkeyCount,
          values: new Map(entry.values.map((value) => [value.name, toValue(value)])),
        });
      }
    });

    return found;
  },
  setString: (key, name, data, kind = "String") =>
    requireReg(["add", key, ...valueArguments(name), "/t", REG_TYPES[kind], "/d", data, "/f"]),
  setDword: (key, name, data) => requireReg(["add", key, ...valueArguments(name), "/t", "REG_DWORD", "/d", String(data), "/f"]),
  deleteValue: (key, name) => deleteIfPresent([key, ...valueArguments(name)]),
  deleteKey: (key) => deleteIfPresent([key]),
};
