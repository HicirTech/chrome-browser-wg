/** Registers the host with Chrome and Edge for the current user, so no elevation is needed: a manifest naming this
 *  executable and the one extension allowed to start it, plus a registry value per browser pointing at that file. */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { EXTENSION_ID } from "../shared/extension-id";
import { HOST_NAME } from "../shared/host-protocol";

const REG_TIMEOUT_MS = 10 * 1000;

const BROWSER_KEYS = {
  chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
} as const;

export interface RegistrationResult {
  readonly browser: keyof typeof BROWSER_KEYS;
  readonly ok: boolean;
}

export const manifestPath = (directory: string): string => join(directory, `${HOST_NAME}.json`);

export const hostManifest = (executablePath: string): Record<string, unknown> => ({
  name: HOST_NAME,
  description: "WG Split companion: a userspace WireGuard tunnel behind a local proxy",
  path: executablePath,
  type: "stdio",
  allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
});

const regExecutable = (): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");

/** reg.exe's exit code. */
const runReg = (args: readonly string[]): Promise<number> =>
  Bun.spawn([regExecutable(), ...args], { stdout: "ignore", stderr: "ignore", timeout: REG_TIMEOUT_MS }).exited;

const eachBrowser = (
  action: (key: string) => Promise<boolean>,
): Promise<RegistrationResult[]> =>
  Promise.all(
    (Object.keys(BROWSER_KEYS) as (keyof typeof BROWSER_KEYS)[]).map(async (browser) => ({
      browser,
      ok: await action(BROWSER_KEYS[browser]),
    })),
  );

export const register = async (directory: string, executablePath: string): Promise<RegistrationResult[]> => {
  const path = manifestPath(directory);
  await mkdir(directory, { recursive: true });
  await Bun.write(path, `${JSON.stringify(hostManifest(executablePath), null, 2)}\n`);
  return eachBrowser(async (key) => (await runReg(["add", key, "/ve", "/t", "REG_SZ", "/d", path, "/f"])) === 0);
};

export const unregister = async (directory: string): Promise<RegistrationResult[]> => {
  const results = await eachBrowser(async (key) => {
    const exists = (await runReg(["query", key])) === 0;
    return !exists || (await runReg(["delete", key, "/f"])) === 0;
  });
  await rm(manifestPath(directory), { force: true });
  return results;
};
