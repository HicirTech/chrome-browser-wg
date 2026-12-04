/** The Windows side of install and uninstall: running hosts, the install folder, and the browsers. */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";

import { quote, runPowerShell, startPowerShell } from "../windows/powershell";
import { windowsRegistry } from "../windows/registry";
import { type InstalledBrowser, type MachineSystem, samePath, type UserSystem } from "./installer";
import { EXECUTABLE_FILE } from "./layout";

const STOP_TIMEOUT_MS = 60 * 1000;
const BROWSER_QUERY_TIMEOUT_MS = 30 * 1000;
/** How long a scheduled delete waits for the uninstall window to close. */
const REMOVE_WAIT_MINUTES = 30;

const HOST_PROCESSES = `Get-CimInstance Win32_Process -Filter ${quote(`Name = '${EXECUTABLE_FILE}'`)}`;

/** Stops the hosts a browser started from `executable`: those get the extension's origin as their first argument,
 *  so a running install or uninstall is never among them. */
const stopHosts = async (executable: string): Promise<number> => {
  const result = await runPowerShell(
    [
      `$hosts = @(${HOST_PROCESSES} | Where-Object { $_.ExecutablePath -eq ${quote(executable)} -and $_.CommandLine -like '*chrome-extension://*' })`,
      "foreach ($process in $hosts) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }",
      "if ($hosts.Count -gt 0) { Wait-Process -Id $hosts.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }",
      "$hosts.Count",
    ].join("\n"),
    STOP_TIMEOUT_MS,
  );
  const stopped = Number.parseInt(result.stdout.trim(), 10);

  if (result.exitCode !== 0 || Number.isNaN(stopped)) {
    throw new Error(`looking for running hosts failed: ${result.stderr.trim()}`);
  }

  return stopped;
};

/** Waits until no host runs from `directory` any more (the uninstall window, when Windows' installed apps started
 *  it from there), then deletes the folder. */
const removeWhenUnused = (directory: string): string =>
  [
    `$prefix = ${quote(`${directory}\\`)}`,
    `$deadline = (Get-Date).AddMinutes(${REMOVE_WAIT_MINUTES})`,
    "do {",
    `  $running = @(${HOST_PROCESSES} | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })`,
    "  if ($running.Count -eq 0) { break }",
    "  Start-Sleep -Seconds 1",
    "} while ((Get-Date) -lt $deadline)",
    `Remove-Item -LiteralPath ${quote(directory)} -Recurse -Force -ErrorAction SilentlyContinue`,
  ].join("\n");

const removeDirectory = async (directory: string): Promise<boolean> => {
  try {
    await rm(directory, { recursive: true, force: true });
    return true;
  } catch {
    await startPowerShell(removeWhenUnused(directory));
    return false;
  }
};

const BROWSER_FILES = [
  { browser: "edge", file: "msedge.exe" },
  { browser: "chrome", file: "chrome.exe" },
] as const;

/** Where the Run dialog finds a program: the user's own entry first, then the machine's. */
const appPathsKeys = (file: string): string[] =>
  ["HKCU", "HKLM"].map((hive) => `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${file}`);

const expandEnvironment = (text: string): string =>
  text.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);

/** The browser executables this user runs now; other users' processes show no path to a non-elevated query. */
const runningBrowserPaths = async (): Promise<string[]> => {
  const filter = BROWSER_FILES.map(({ file }) => `Name = '${file}'`).join(" OR ");
  const result = await runPowerShell(
    `Get-CimInstance Win32_Process -Filter ${quote(filter)} | ForEach-Object { $_.ExecutablePath } | Where-Object { $_ } | Sort-Object -Unique`,
    BROWSER_QUERY_TIMEOUT_MS,
  );

  if (result.exitCode !== 0) {
    throw new Error(`looking for running browsers failed: ${result.stderr.trim()}`);
  }

  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
};

const findBrowsers = async (): Promise<InstalledBrowser[]> => {
  const [found, running] = await Promise.all([
    windowsRegistry.read(BROWSER_FILES.flatMap(({ file }) => appPathsKeys(file))),
    runningBrowserPaths(),
  ]);

  return BROWSER_FILES.flatMap(({ browser, file }) => {
    for (const key of appPathsKeys(file)) {
      const value = found.get(key)?.values.get("");

      if (value !== undefined && value.kind !== "Other") {
        const executable = expandEnvironment(value.data.replaceAll('"', ""));
        return existsSync(executable)
          ? [{ browser, executable, running: running.some((path) => samePath(path, executable)) }]
          : [];
      }
    }

    return [];
  });
};

const openInBrowser = (executable: string, file: string): void => {
  spawn(executable, [file], { detached: true, stdio: "ignore" }).unref();
};

/** Only a console window can answer: a piped or redirected stdin cannot. */
const waitForEnter = (message: string): boolean => {
  if (process.stdin.isTTY !== true) {
    return false;
  }

  prompt(message);
  return true;
};

export const windowsMachineSystem: MachineSystem = { registry: windowsRegistry, stopHosts, removeDirectory };

export const windowsUserSystem: UserSystem = { registry: windowsRegistry, findBrowsers, openInBrowser, waitForEnter };
