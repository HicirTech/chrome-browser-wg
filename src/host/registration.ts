/** Registers the host with Chrome and Edge: a manifest naming the executable and the one extension allowed to start
 *  it, plus a registry value per browser pointing at that file. `register` does it for the current user under HKCU,
 *  with no elevation; `install` does it for every user under HKLM. Browsers look under HKCU first. */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { EXTENSION_ID } from "../shared/extension-id";
import { HOST_NAME } from "../shared/host-protocol";
import type { Registry } from "./windows/registry";

export type Hive = "HKCU" | "HKLM";

export const BROWSERS = ["chrome", "edge"] as const;
export type Browser = (typeof BROWSERS)[number];

const BROWSER_KEYS: Readonly<Record<Browser, string>> = {
  chrome: "SOFTWARE\\Google\\Chrome",
  edge: "SOFTWARE\\Microsoft\\Edge",
};

export const browserKey = (hive: Hive, browser: Browser): string => `${hive}\\${BROWSER_KEYS[browser]}`;

export const nativeMessagingKey = (hive: Hive, browser: Browser): string =>
  `${browserKey(hive, browser)}\\NativeMessagingHosts\\${HOST_NAME}`;

export interface RegistrationResult {
  readonly browser: Browser;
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

const eachBrowser = (action: (browser: Browser) => Promise<void>): Promise<RegistrationResult[]> =>
  Promise.all(
    BROWSERS.map(async (browser) => {
      try {
        await action(browser);
        return { browser, ok: true };
      } catch {
        return { browser, ok: false };
      }
    }),
  );

export const register = async (
  registry: Registry,
  hive: Hive,
  directory: string,
  executablePath: string,
): Promise<RegistrationResult[]> => {
  const path = manifestPath(directory);
  await mkdir(directory, { recursive: true });
  await Bun.write(path, `${JSON.stringify(hostManifest(executablePath), null, 2)}\n`);
  return eachBrowser((browser) => registry.setString(nativeMessagingKey(hive, browser), "", path));
};

export const unregister = async (registry: Registry, hive: Hive, directory: string): Promise<RegistrationResult[]> => {
  const results = await eachBrowser((browser) => registry.deleteKey(nativeMessagingKey(hive, browser)));
  await rm(manifestPath(directory), { force: true });
  return results;
};
