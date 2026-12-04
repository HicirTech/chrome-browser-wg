/** The commands a person runs by hand. Each prints one JSON object; nothing printed contains key material. */

import { basename } from "node:path";

import { EXTENSION_ID } from "../shared/extension-id";
import { describeError, withTimeout } from "../shared/timeout";
import { dataDirectory } from "./data-directory";
import { summarizeProfile } from "./profile-summary";
import { manifestPath, register, unregister } from "./registration";
import { dpapiProtector } from "./storage/dpapi";
import { createProfileStore } from "./storage/profile-store";
import { openTunnel, type Tunnel } from "./tunnel/tunnel";
import { parseWgConfig } from "./wg-config";

export const ExitCode = { ok: 0, checkFailed: 2, config: 3, unreachable: 4, usage: 64 } as const;

const DEFAULT_CHECK_URL = "http://example.com/";
const CHECK_HTTP_TIMEOUT_MS = 20 * 1000;
const DEFAULT_HTTP_PORT = 80;

const USAGE = `Usage: wg-split-host <command>

  register                 Let Chrome and Edge start this host (current user, no elevation).
  unregister               Undo register.
  import <file>            Store a wg-quick config, protected with DPAPI.
  check [--config <file>] [--http <url>]
                           Bring the tunnel up, then GET a plain-HTTP URL through it
                           (default ${DEFAULT_CHECK_URL}).
  help                     Show this text.`;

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

  const results = await register(dataDirectory(), process.execPath);
  const failed = results.filter((result) => !result.ok).map((result) => result.browser);
  const summary = failed.length === 0 ? "registered for Chrome and Edge" : `registry write failed for ${failed.join(", ")}`;
  print({ ok: failed.length === 0, summary, manifest: manifestPath(dataDirectory()), executable: process.execPath, extensionId: EXTENSION_ID });
  return failed.length === 0 ? ExitCode.ok : ExitCode.checkFailed;
};

const unregisterCommand = async (): Promise<number> => {
  const failed = (await unregister(dataDirectory())).filter((result) => !result.ok).map((result) => result.browser);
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

const COMMANDS: Readonly<Record<string, (args: readonly string[]) => Promise<number>>> = {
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
  }
};
