/** The commands a person runs by hand. Each prints one JSON object; nothing printed contains key material. */

import { basename, dirname, join } from "node:path";

import packageJson from "../../package.json";
import { EXTENSION_ID } from "../shared/extension-id";
import { describeError, withTimeout } from "../shared/timeout";
import { dataDirectory } from "./data-directory";
import {
  installForUser,
  installMachine,
  type InstallSource,
  type MachineSystem,
  type Report,
  uninstallMachine,
} from "./install/installer";
import { CRX_FILE, type InstallLayout, installLayout } from "./install/layout";
import { windowsMachineSystem, windowsUserSystem } from "./install/system";
import { summarizeProfile } from "./profile-summary";
import { manifestPath, register, unregister } from "./registration";
import { dpapiProtector } from "./storage/dpapi";
import { createProfileStore } from "./storage/profile-store";
import { openTunnel, type Tunnel } from "./tunnel/tunnel";
import { parseWgConfig } from "./wg-config";
import { isElevated, runElevated } from "./windows/elevation";
import { windowsRegistry } from "./windows/registry";

export const ExitCode = { ok: 0, checkFailed: 2, config: 3, unreachable: 4, usage: 64 } as const;

const DEFAULT_CHECK_URL = "http://example.com/";
const CHECK_HTTP_TIMEOUT_MS = 20 * 1000;
const DEFAULT_HTTP_PORT = 80;

const USAGE = `Usage: wg-split-host <command>

  install                  Install for every user of this PC, after a UAC prompt: the host and the
                           packed extension go to Program Files, and Chrome and Edge policies let the
                           extension be added without developer mode. Run it from the release folder.
  uninstall                Undo install. The imported config stays in %LOCALAPPDATA%\\wg-split.
  register                 Let Chrome and Edge start this host (current user, no elevation).
  unregister               Undo register.
  import <file>            Store a wg-quick config, protected with DPAPI.
  check [--config <file>] [--http <url>]
                           Bring the tunnel up, then GET a plain-HTTP URL through it
                           (default ${DEFAULT_CHECK_URL}).
  help                     Show this text.

Any command takes --pause: wait for Enter before exiting, so a window opened for it stays readable.`;

const print = (result: Record<string, unknown>): void => {
  console.log(JSON.stringify(result, null, 2));
};

const profileStore = () => createProfileStore(dataDirectory(), dpapiProtector);

const optionValue = (args: readonly string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};

/** Only the built executable can be registered: a browser cannot start bun.exe with our script. */
const isBuiltExecutable = (): boolean => !/^bun(\.exe)?$/i.test(basename(process.execPath));

const registerCommand = async (): Promise<number> => {
  if (!isBuiltExecutable()) {
    print({ ok: false, summary: "register must run from the built wg-split-host.exe" });
    return ExitCode.usage;
  }

  const results = await register(windowsRegistry, "HKCU", dataDirectory(), process.execPath);
  const failed = results.filter((result) => !result.ok).map((result) => result.browser);
  const summary = failed.length === 0 ? "registered for Chrome and Edge" : `registry write failed for ${failed.join(", ")}`;
  print({ ok: failed.length === 0, summary, manifest: manifestPath(dataDirectory()), executable: process.execPath, extensionId: EXTENSION_ID });
  return failed.length === 0 ? ExitCode.ok : ExitCode.checkFailed;
};

const unregisterCommand = async (): Promise<number> => {
  const failed = (await unregister(windowsRegistry, "HKCU", dataDirectory()))
    .filter((result) => !result.ok)
    .map((result) => result.browser);
  print({ ok: failed.length === 0, summary: failed.length === 0 ? "unregistered" : `registry delete failed for ${failed.join(", ")}` });
  return failed.length === 0 ? ExitCode.ok : ExitCode.checkFailed;
};

const importCommand = async (args: readonly string[]): Promise<number> => {
  const [path] = args;

  if (path === undefined) {
    print({ ok: false, summary: "import needs a config file" });
    return ExitCode.usage;
  }

  const text = await Bun.file(path).text();
  const parsed = parseWgConfig(text);

  if (!parsed.ok) {
    print({ ok: false, summary: `config invalid: ${parsed.error}` });
    return ExitCode.config;
  }

  await profileStore().save(text);
  print({ ok: true, summary: "profile imported", profile: summarizeProfile(parsed.config) });
  return ExitCode.ok;
};

const fetchStatusLine = async (tunnel: Tunnel, url: URL): Promise<string> => {
  const connection = await tunnel.connect(url.hostname, url.port === "" ? DEFAULT_HTTP_PORT : Number(url.port));
  const request = `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: wg-split-check\r\nConnection: close\r\n\r\n`;
  const reader = connection.readable.getReader();
  const decoder = new TextDecoder();
  let received = "";

  await connection.writable.getWriter().write(new TextEncoder().encode(request));

  for (let result = await reader.read(); !result.done && !received.includes("\r\n"); result = await reader.read()) {
    received += decoder.decode(result.value, { stream: true });
  }

  await connection.close();
  return received.split("\r\n")[0] ?? "";
};

const checkCommand = async (args: readonly string[]): Promise<number> => {
  const configPath = optionValue(args, "--config");
  const url = URL.parse(optionValue(args, "--http") ?? DEFAULT_CHECK_URL);

  if (url === null || url.protocol !== "http:") {
    print({ ok: false, summary: "--http needs a plain http:// URL" });
    return ExitCode.usage;
  }

  const text = configPath === undefined ? await profileStore().load() : await Bun.file(configPath).text();
  const parsed = text === null ? null : parseWgConfig(text);

  if (parsed === null || !parsed.ok) {
    print({ ok: false, summary: parsed === null ? "no profile: run import <file> or pass --config <file>" : `config invalid: ${parsed.error}` });
    return ExitCode.config;
  }

  const startedAt = performance.now();
  let tunnel: Tunnel;

  try {
    tunnel = await openTunnel(parsed.config, { onPeerEvent: () => undefined, log: (message) => console.error(message) });
  } catch (cause) {
    print({ ok: false, summary: `tunnel failed: ${describeError(cause)}` });
    return ExitCode.unreachable;
  }

  const handshakeMs = Math.round(performance.now() - startedAt);

  try {
    const statusLine = await withTimeout(fetchStatusLine(tunnel, url), CHECK_HTTP_TIMEOUT_MS, `GET ${url.href}`);
    print({ ok: true, summary: `handshake in ${handshakeMs} ms; ${url.href} answered ${statusLine}`, handshakeMs, statusLine });
    return ExitCode.ok;
  } catch (cause) {
    print({ ok: false, summary: `handshake in ${handshakeMs} ms, then GET ${url.href} failed: ${describeError(cause)}`, handshakeMs });
    return ExitCode.checkFailed;
  } finally {
    tunnel.close();
  }
};

/** The part of install or uninstall that needs administrator rights; what it did comes back for printing. */
interface MachineResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly steps: readonly string[];
}

type MachineCommand = "install" | "uninstall";

const programFilesLayout = (): InstallLayout => {
  const programFiles = process.env.ProgramFiles;

  if (programFiles === undefined || programFiles === "") {
    throw new Error("ProgramFiles is not set");
  }

  return installLayout(programFiles);
};

/** The release folder this executable runs from holds the packed extension too. */
const releaseSource = async (): Promise<InstallSource> => {
  const crx = join(dirname(process.execPath), CRX_FILE);

  if (!(await Bun.file(crx).exists())) {
    throw new Error(`${CRX_FILE} must sit next to ${basename(process.execPath)}: extract the whole release zip first`);
  }

  return { executable: process.execPath, crx };
};

const MACHINE_ACTIONS: Readonly<
  Record<MachineCommand, (system: MachineSystem, layout: InstallLayout, report: Report) => Promise<void>>
> = {
  install: async (system, layout, report) => installMachine(system, layout, await releaseSource(), report),
  uninstall: uninstallMachine,
};

const runMachineAction = async (command: MachineCommand): Promise<MachineResult> => {
  const steps: string[] = [];

  try {
    await MACHINE_ACTIONS[command](windowsMachineSystem, programFilesLayout(), (step) => steps.push(step));
    return { ok: true, summary: `${command} done`, steps };
  } catch (cause) {
    return { ok: false, summary: describeError(cause), steps };
  }
};

/** Runs the machine-wide part here when this process is elevated, otherwise in an elevated copy of it. */
const machineResult = async (command: MachineCommand, elevated: boolean): Promise<MachineResult> => {
  if (elevated) {
    return runMachineAction(command);
  }

  const run = await runElevated([command]);

  if (run.declined) {
    return { ok: false, summary: "administrator rights were declined, so nothing changed", steps: [] };
  }

  if (run.output === null) {
    const detail = run.error === "" ? "" : `: ${run.error}`;
    return { ok: false, summary: `the elevated ${command} ended with exit code ${run.exitCode}${detail}`, steps: [] };
  }

  return JSON.parse(run.output) as MachineResult;
};

/** The elevated copy has no window anyone reads: it hands its result back through a file. */
const writeElevatedResult = async (path: string, command: MachineCommand): Promise<number> => {
  const result = await runMachineAction(command);
  await Bun.write(path, JSON.stringify(result));
  return result.ok ? ExitCode.ok : ExitCode.checkFailed;
};

const installCommand = async (args: readonly string[]): Promise<number> => {
  if (!isBuiltExecutable()) {
    print({ ok: false, summary: "install must run from the built wg-split-host.exe" });
    return ExitCode.usage;
  }

  const resultFile = optionValue(args, "--result-file");

  if (resultFile !== undefined) {
    return writeElevatedResult(resultFile, "install");
  }

  const elevated = await isElevated();
  const machine = await machineResult("install", elevated);

  if (!machine.ok) {
    print({ ok: false, summary: `install failed: ${machine.summary}`, steps: machine.steps });
    return ExitCode.checkFailed;
  }

  const steps = [...machine.steps];
  // An elevated process would start the browser elevated too, so then the person opens the extension themselves.
  const next = await installForUser(windowsUserSystem, programFilesLayout(), dataDirectory(), !elevated, (step) =>
    steps.push(step),
  );
  print({
    ok: true,
    summary: `installed WG Split ${packageJson.version} for every user of this PC`,
    extensionId: EXTENSION_ID,
    steps,
    next,
  });
  return ExitCode.ok;
};

const uninstallCommand = async (args: readonly string[]): Promise<number> => {
  if (!isBuiltExecutable()) {
    print({ ok: false, summary: "uninstall must run from the built wg-split-host.exe" });
    return ExitCode.usage;
  }

  const resultFile = optionValue(args, "--result-file");

  if (resultFile !== undefined) {
    return writeElevatedResult(resultFile, "uninstall");
  }

  const machine = await machineResult("uninstall", await isElevated());

  if (!machine.ok) {
    print({ ok: false, summary: `uninstall failed: ${machine.summary}`, steps: machine.steps });
    return ExitCode.checkFailed;
  }

  print({
    ok: true,
    summary: "uninstalled WG Split",
    steps: machine.steps,
    next: [
      "Remove WG Split in edge://extensions or chrome://extensions; without the policy the browser switches it off.",
      `Your imported config stays in ${dataDirectory()}; delete that folder to remove it too.`,
    ],
  });
  return ExitCode.ok;
};

const COMMANDS: Readonly<Record<string, (args: readonly string[]) => Promise<number>>> = {
  install: installCommand,
  uninstall: uninstallCommand,
  register: registerCommand,
  unregister: unregisterCommand,
  import: importCommand,
  check: checkCommand,
};

export const runCommand = async (args: readonly string[]): Promise<number> => {
  const [name, ...rest] = args;
  const command = name === undefined ? undefined : COMMANDS[name];

  if (command === undefined) {
    console.log(USAGE);
    return name === undefined || name === "help" ? ExitCode.ok : ExitCode.usage;
  }

  try {
    return await command(rest);
  } catch (cause) {
    print({ ok: false, summary: `${name} failed: ${describeError(cause)}` });
    return ExitCode.config;
  } finally {
    if (rest.includes("--pause")) {
      prompt("Press Enter to close.");
    }
  }
};
