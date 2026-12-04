/** `install` and `uninstall` for every user of the PC. Install puts the host and the packed extension in Program
 *  Files, registers the host under HKLM, and sets two Chrome and Edge policies: ExtensionInstallSources lets the browser
 *  add the extension from that folder's file:// URL, and ExtensionInstallAllowlist keeps it switched on although it
 *  does not come from a store. Without them only developer mode can load it. Install also lists WG Split in Windows'
 *  installed apps. Each step can run again; other programs' policy entries stay as they were. */

import { copyFile, mkdir, rename, stat } from "node:fs/promises";
import { resolve } from "node:path";

import packageJson from "../../../package.json";
import { EXTENSION_ID } from "../../shared/extension-id";
import {
  BROWSERS,
  type Browser,
  browserKey,
  nativeMessagingKey,
  register,
  type RegistrationResult,
  unregister,
} from "../registration";
import type { Registry, RegistryValue } from "../windows/registry";
import { type InstallLayout, installSourcePattern, PRODUCT_NAME } from "./layout";
import { addEntry, removeEntry, type ValueChange } from "./policy-list";

const POLICY_KEYS: Readonly<Record<Browser, string>> = {
  chrome: "HKLM\\SOFTWARE\\Policies\\Google\\Chrome",
  edge: "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge",
};

const ALLOWLIST = "ExtensionInstallAllowlist";
const SOURCES = "ExtensionInstallSources";

export const UNINSTALL_KEY = `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT_NAME}`;

export const policyListKey = (browser: Browser, policy: typeof ALLOWLIST | typeof SOURCES): string =>
  `${POLICY_KEYS[browser]}\\${policy}`;

/** Keys install can create on the way to its values. Uninstall deletes those left with no values and no subkeys, but
 *  never their parents (SOFTWARE, Policies, Microsoft), which Windows fills itself. */
const CREATED_KEYS: readonly string[] = [
  ...BROWSERS.flatMap((browser) => [policyListKey(browser, ALLOWLIST), policyListKey(browser, SOURCES), POLICY_KEYS[browser]]),
  "HKLM\\SOFTWARE\\Policies\\Google",
  ...BROWSERS.flatMap((browser) => [`${browserKey("HKLM", browser)}\\NativeMessagingHosts`, browserKey("HKLM", browser)]),
  "HKLM\\SOFTWARE\\Google",
];

export interface MachineSystem {
  readonly registry: Registry;
  /** Stops the hosts a browser started from `executable`, and returns how many. */
  readonly stopHosts: (executable: string) => Promise<number>;
  /** Deletes `directory`, or, while a process still runs from it, has it deleted once none does; returns whether it
   *  is gone already. */
  readonly removeDirectory: (directory: string) => Promise<boolean>;
}

const BROWSER_NAMES: Readonly<Record<Browser, string>> = { chrome: "Chrome", edge: "Edge" };
const POLICY_PAGES: Readonly<Record<Browser, string>> = { chrome: "chrome://policy", edge: "edge://policy" };

export interface InstalledBrowser {
  readonly browser: Browser;
  readonly executable: string;
  /** A running browser keeps the policies it read before install until they are reloaded. */
  readonly running: boolean;
}

export interface UserSystem {
  readonly registry: Registry;
  /** The installed ones of Chrome and Edge. */
  readonly findBrowsers: () => Promise<InstalledBrowser[]>;
  readonly openInBrowser: (executable: string, file: string) => void;
  /** Shows `message` and waits for Enter; returns false at once when no one can answer. */
  readonly waitForEnter: (message: string) => boolean;
}

/** What `install` copies: the host it runs as, and the packed extension next to it in the release folder. */
export interface InstallSource {
  readonly executable: string;
  readonly crx: string;
}

/** Tells the person running install or uninstall what was done. */
export type Report = (step: string) => void;

type ListEdit = (values: ReadonlyMap<string, RegistryValue>, entry: string) => ValueChange[];

export const samePath = (first: string, second: string): boolean =>
  resolve(first).toLowerCase() === resolve(second).toLowerCase();

/** Copies through a temporary name, so a failed copy leaves the installed file whole. Running install from the
 *  installed folder copies nothing. */
const copyInto = async (source: string, target: string): Promise<void> => {
  if (samePath(source, target)) {
    return;
  }

  const partial = `${target}.partial`;
  await copyFile(source, partial);
  await rename(partial, target);
};

const requireAll = (results: readonly RegistrationResult[], what: string): void => {
  const failed = results.filter((result) => !result.ok).map((result) => result.browser);

  if (failed.length > 0) {
    throw new Error(`${what} failed for ${failed.join(" and ")}`);
  }
};

/** Applies `edit` to both policy lists of both browsers; returns how many values changed. */
const editPolicies = async (registry: Registry, layout: InstallLayout, edit: ListEdit): Promise<number> => {
  const lists = BROWSERS.flatMap((browser) => [
    { key: policyListKey(browser, ALLOWLIST), entry: EXTENSION_ID },
    { key: policyListKey(browser, SOURCES), entry: installSourcePattern(layout.directory) },
  ]);
  const current = await registry.read(lists.map(({ key }) => key));
  let changed = 0;

  for (const { key, entry } of lists) {
    for (const { name, value } of edit(current.get(key)?.values ?? new Map(), entry)) {
      await (value === null ? registry.deleteValue(key, name) : registry.setString(key, name, value.data, value.kind));
      changed += 1;
    }
  }

  return changed;
};

const listInInstalledApps = async (registry: Registry, layout: InstallLayout): Promise<void> => {
  const bytes = (await stat(layout.executable)).size + (await stat(layout.crx)).size;
  const uninstall = `"${layout.executable}" uninstall`;
  const strings: readonly (readonly [string, string])[] = [
    ["DisplayName", PRODUCT_NAME],
    ["DisplayVersion", packageJson.version],
    ["DisplayIcon", layout.executable],
    ["InstallLocation", layout.directory],
    ["UninstallString", `${uninstall} --pause`],
    ["QuietUninstallString", uninstall],
  ];

  for (const [name, data] of strings) {
    await registry.setString(UNINSTALL_KEY, name, data);
  }

  await registry.setDword(UNINSTALL_KEY, "EstimatedSize", Math.ceil(bytes / 1024));
  await registry.setDword(UNINSTALL_KEY, "NoModify", 1);
  await registry.setDword(UNINSTALL_KEY, "NoRepair", 1);
};

const parentOf = (key: string): string => key.slice(0, key.lastIndexOf("\\")).toLowerCase();
const depth = (key: string): number => key.split("\\").length;

const deleteEmptyKeys = async (registry: Registry): Promise<void> => {
  const keys = [...CREATED_KEYS].sort((first, second) => depth(second) - depth(first));
  const found = await registry.read(keys);
  const deleted: string[] = [];

  for (const key of keys) {
    const state = found.get(key);
    const deletedSubkeys = deleted.filter((child) => parentOf(child) === key.toLowerCase()).length;

    if (state !== undefined && state.values.size === 0 && state.subkeyCount === deletedSubkeys) {
      await registry.deleteKey(key);
      deleted.push(key);
    }
  }
};

/** Installs or repairs the parts for every user; needs administrator rights. */
export const installMachine = async (
  system: MachineSystem,
  layout: InstallLayout,
  source: InstallSource,
  report: Report,
): Promise<void> => {
  const stopped = await system.stopHosts(layout.executable);

  if (stopped > 0) {
    report(`stopped ${stopped} running host process(es) so the host can be replaced`);
  }

  await mkdir(layout.directory, { recursive: true });
  await copyInto(source.executable, layout.executable);
  await copyInto(source.crx, layout.crx);
  report(`copied the host and the packed extension to ${layout.directory}`);

  requireAll(await register(system.registry, "HKLM", layout.directory, layout.executable), "registering the host");
  report("registered the host with Chrome and Edge for every user");

  const changed = await editPolicies(system.registry, layout, addEntry);
  report(
    changed > 0
      ? "set the Chrome and Edge policies that let the extension be added from there"
      : "the Chrome and Edge policies were already set",
  );

  await listInInstalledApps(system.registry, layout);
  report(`listed ${PRODUCT_NAME} in Windows' installed apps`);
};

/** Undoes installMachine; needs administrator rights. */
export const uninstallMachine = async (system: MachineSystem, layout: InstallLayout, report: Report): Promise<void> => {
  const changed = await editPolicies(system.registry, layout, removeEntry);
  report(changed > 0 ? "removed the extension from the Chrome and Edge policies" : "no Chrome or Edge policy named the extension");

  requireAll(await unregister(system.registry, "HKLM", layout.directory), "unregistering the host");
  await system.registry.deleteKey(UNINSTALL_KEY);
  await deleteEmptyKeys(system.registry);
  report(`unregistered the host and removed ${PRODUCT_NAME} from Windows' installed apps`);

  const stopped = await system.stopHosts(layout.executable);

  if (stopped > 0) {
    report(`stopped ${stopped} running host process(es)`);
  }

  report(
    (await system.removeDirectory(layout.directory))
      ? `deleted ${layout.directory}`
      : `${layout.directory} will be deleted when this window closes`,
  );
};

const names = (browsers: readonly InstalledBrowser[]): string =>
  browsers.map(({ browser }) => BROWSER_NAMES[browser]).join(" and ");

const policyPages = (browsers: readonly Browser[]): string =>
  browsers.map((browser) => POLICY_PAGES[browser]).join(" or ");

/** Chrome and Edge read policies when they start, on Reload policies and every 15 minutes. Nothing tells a running
 *  one that install wrote them: gpupdate, even with /force, does not while no Group Policy object changed. */
const reloadRequest = (running: readonly InstalledBrowser[]): string =>
  [
    `${PRODUCT_NAME} is installed.`,
    ...running.map(
      ({ browser }) =>
        `${BROWSER_NAMES[browser]} is already running and refuses the extension until you open ${POLICY_PAGES[browser]} and click Reload policies.`,
    ),
    "Do that, then press Enter here.",
  ].join(" ");

/** The rest of install, as the person who ran it: drops their own `register`, which browsers would find before the
 *  registration for every user, and opens the extension in their browsers to add, once a running one has reloaded
 *  its policies. Returns what is left to do. */
export const installForUser = async (
  system: UserSystem,
  layout: InstallLayout,
  dataDirectory: string,
  openBrowsers: boolean,
  report: Report,
): Promise<string[]> => {
  const ownRegistration = await system.registry.read(BROWSERS.map((browser) => nativeMessagingKey("HKCU", browser)));

  if (ownRegistration.size > 0) {
    requireAll(await unregister(system.registry, "HKCU", dataDirectory), "removing your own registration");
    report("removed your own registration from `register`, which the browsers would have used instead");
  }

  const found = openBrowsers ? await system.findBrowsers() : [];
  const running = found.filter((browser) => browser.running);
  const reloaded = running.length === 0 || system.waitForEnter(reloadRequest(running));
  const opened = reloaded ? found : found.filter((browser) => !browser.running);

  for (const browser of opened) {
    system.openInBrowser(browser.executable, layout.crx);
  }

  const next: string[] = [];

  if (opened.length > 0) {
    report(`opened the packed extension in ${names(opened)}`);
    next.push(
      `Choose Add extension in ${names(opened)}. If it is refused, open ${policyPages(opened.map(({ browser }) => browser))}, click Reload policies and open ${layout.crx} again.`,
    );
  }

  for (const { browser } of found.filter((candidate) => !opened.includes(candidate))) {
    next.push(
      `${BROWSER_NAMES[browser]} is already running: open ${POLICY_PAGES[browser]}, click Reload policies, then open ${layout.crx} in it and choose Add extension.`,
    );
  }

  if (found.length === 0) {
    next.push(
      `Open ${layout.crx} in Chrome or Edge (drag it into a window) and choose Add extension. If it is refused, open ${policyPages(BROWSERS)}, click Reload policies and open the file again.`,
    );
  }

  next.push("Then open WG Split's settings page and import your WireGuard .conf file.");
  return next;
};
