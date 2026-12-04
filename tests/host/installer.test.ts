import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import packageJson from "../../package.json";
import {
  type InstalledBrowser,
  installForUser,
  installMachine,
  type MachineSystem,
  policyListKey,
  uninstallMachine,
  UNINSTALL_KEY,
  type UserSystem,
} from "../../src/host/install/installer";
import { type InstallLayout, installLayout, installSourcePattern } from "../../src/host/install/layout";
import { manifestPath, nativeMessagingKey } from "../../src/host/registration";
import { EXTENSION_ID } from "../../src/shared/extension-id";
import { createFakeRegistry, type FakeRegistry } from "../fakes/registry";

/** What this PC had before: another extension installed the same way, and unrelated keys under the same parents. */
const OTHER_EXTENSION = "depfephlihlpjongicnfpamafnheedip";
const OTHER_SOURCE = "file:///W:/AvLoaderProj/avLoaderChromePlugin-crx/*";
const BEFORE = {
  "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\ExtensionInstallAllowlist": { 1: OTHER_EXTENSION },
  "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\ExtensionInstallSources": { 1: OTHER_SOURCE },
  "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate": { ElevateNonAdmins: "1" },
  "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other App": { DisplayName: "Other App" },
};

const string = (data: string) => ({ kind: "String", data }) as const;

interface Fixture {
  readonly registry: FakeRegistry;
  readonly system: MachineSystem;
  readonly layout: InstallLayout;
  readonly release: { readonly executable: string; readonly crx: string };
  readonly stopped: string[];
  readonly steps: string[];
}

describe("installMachine and uninstallMachine", () => {
  let root: string;
  let fixture: Fixture;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "wg-split-install-"));
    const releaseDirectory = join(root, "release");
    const release = { executable: join(releaseDirectory, "wg-split-host.exe"), crx: join(releaseDirectory, "wg-split.crx") };
    await rm(releaseDirectory, { recursive: true, force: true });
    await Bun.write(release.executable, "host executable");
    await Bun.write(release.crx, "packed extension");

    const registry = createFakeRegistry(BEFORE);
    const stopped: string[] = [];
    const system: MachineSystem = {
      registry,
      stopHosts: async (executable) => {
        stopped.push(executable);
        return 0;
      },
      removeDirectory: async (directory) => {
        await rm(directory, { recursive: true, force: true });
        return true;
      },
    };

    fixture = { registry, system, layout: installLayout(join(root, "Program Files")), release, stopped, steps: [] };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const install = () => installMachine(fixture.system, fixture.layout, fixture.release, (step) => fixture.steps.push(step));
  const uninstall = () => uninstallMachine(fixture.system, fixture.layout, (step) => fixture.steps.push(step));

  test("copies the release, registers the host and appends to the policies another program set", async () => {
    await install();

    const snapshot = fixture.registry.snapshot();
    const key = (path: string) => snapshot[path.toLowerCase()];
    const source = installSourcePattern(fixture.layout.directory);

    expect(await Bun.file(fixture.layout.executable).text()).toBe("host executable");
    expect(await Bun.file(fixture.layout.crx).text()).toBe("packed extension");
    expect((await readdir(fixture.layout.directory)).sort()).toEqual(["wg-split-host.exe", "wg-split.crx", "wg_split_host.json"]);
    expect(await Bun.file(manifestPath(fixture.layout.directory)).json()).toMatchObject({
      path: fixture.layout.executable,
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
    });
    expect(key(nativeMessagingKey("HKLM", "chrome"))).toEqual({ "": string(manifestPath(fixture.layout.directory)) });
    expect(key(nativeMessagingKey("HKLM", "edge"))).toEqual({ "": string(manifestPath(fixture.layout.directory)) });
    expect(key(policyListKey("edge", "ExtensionInstallAllowlist"))).toEqual({ 1: string(OTHER_EXTENSION), 2: string(EXTENSION_ID) });
    expect(key(policyListKey("edge", "ExtensionInstallSources"))).toEqual({ 1: string(OTHER_SOURCE), 2: string(source) });
    expect(key(policyListKey("chrome", "ExtensionInstallAllowlist"))).toEqual({ 1: string(EXTENSION_ID) });
    expect(key(policyListKey("chrome", "ExtensionInstallSources"))).toEqual({ 1: string(source) });
    expect(key(UNINSTALL_KEY)).toMatchObject({
      DisplayName: string("WG Split"),
      DisplayVersion: string(packageJson.version),
      InstallLocation: string(fixture.layout.directory),
      UninstallString: string(`"${fixture.layout.executable}" uninstall --pause`),
      QuietUninstallString: string(`"${fixture.layout.executable}" uninstall`),
    });
    expect(fixture.stopped).toEqual([fixture.layout.executable]);
  });

  test("changes nothing more when run again", async () => {
    await install();
    const once = fixture.registry.snapshot();

    await install();

    expect(fixture.registry.snapshot()).toEqual(once);
  });

  test("uninstall leaves the registry exactly as it was before install, and removes the folder", async () => {
    const before = fixture.registry.snapshot();

    await install();
    await uninstall();

    expect(fixture.registry.snapshot()).toEqual(before);
    expect(await Bun.file(fixture.layout.executable).exists()).toBe(false);
    expect(fixture.stopped).toEqual([fixture.layout.executable, fixture.layout.executable]);
  });

  test("uninstall keeps an entry another program added after ours, moved into our place", async () => {
    await install();
    await fixture.registry.setString(policyListKey("edge", "ExtensionInstallAllowlist"), "3", "addedlater");

    await uninstall();

    expect(fixture.registry.snapshot()[policyListKey("edge", "ExtensionInstallAllowlist").toLowerCase()]).toEqual({
      1: string(OTHER_EXTENSION),
      2: string("addedlater"),
    });
  });

  test("uninstall without an install changes nothing", async () => {
    const before = fixture.registry.snapshot();

    await uninstall();

    expect(fixture.registry.snapshot()).toEqual(before);
  });

  test("install from the installed folder repairs without copying a file onto itself", async () => {
    await install();
    await Bun.write(fixture.layout.crx, "packed extension");

    await installMachine(fixture.system, fixture.layout, { executable: fixture.layout.executable, crx: fixture.layout.crx }, () => undefined);

    expect(await Bun.file(fixture.layout.executable).text()).toBe("host executable");
  });
});

describe("installSourcePattern", () => {
  test.if(process.platform === "win32")("percent-encodes the folder as the browser's file URL does", () => {
    expect(installSourcePattern("C:\\Program Files\\WG Split")).toBe("file:///C:/Program%20Files/WG%20Split/*");
  });
});

describe("installForUser", () => {
  const layout = installLayout("C:\\Program Files");
  const edge = (running: boolean): InstalledBrowser => ({ browser: "edge", executable: "C:\\Edge\\msedge.exe", running });
  const chrome = (running: boolean): InstalledBrowser => ({ browser: "chrome", executable: "C:\\Chrome\\chrome.exe", running });

  let dataDirectory: string;
  /** What the person was asked and which browser got which file, in order. */
  let events: unknown[][];

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "wg-split-user-"));
    events = [];
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });

  /** `answers` tells whether someone is at the window to press Enter. */
  const userSystem = (browsers: readonly InstalledBrowser[], answers = true, registry: FakeRegistry = createFakeRegistry()): UserSystem => ({
    registry,
    findBrowsers: async () => [...browsers],
    openInBrowser: (executable, file) => events.push(["open", executable, file]),
    waitForEnter: (message) => {
      events.push(["ask", message]);
      return answers;
    },
  });

  const install = (system: UserSystem, openBrowsers = true) =>
    installForUser(system, layout, dataDirectory, openBrowsers, () => undefined);

  test("drops the user's own registration, which browsers would prefer, and opens the extension in each browser", async () => {
    const registry = createFakeRegistry({ [nativeMessagingKey("HKCU", "edge")]: { "": manifestPath(dataDirectory) } });
    await writeFile(manifestPath(dataDirectory), "{}");

    const next = await install(userSystem([edge(false), chrome(false)], true, registry));

    expect(await registry.read([nativeMessagingKey("HKCU", "edge"), nativeMessagingKey("HKCU", "chrome")])).toEqual(new Map());
    expect(await Bun.file(manifestPath(dataDirectory)).exists()).toBe(false);
    expect(events).toEqual([
      ["open", "C:\\Edge\\msedge.exe", layout.crx],
      ["open", "C:\\Chrome\\chrome.exe", layout.crx],
    ]);
    expect(next[0]).toContain("Add extension");
  });

  test("has a running browser reload its policies before it opens the extension", async () => {
    await install(userSystem([edge(true), chrome(false)]));

    expect(events).toEqual([
      ["ask", expect.stringContaining("edge://policy")],
      ["open", "C:\\Edge\\msedge.exe", layout.crx],
      ["open", "C:\\Chrome\\chrome.exe", layout.crx],
    ]);
    expect(events[0]?.[1]).not.toContain("chrome://policy");
  });

  test("leaves a running browser alone when no one can press Enter, and says how to finish there", async () => {
    const next = await install(userSystem([edge(true), chrome(false)], false));

    expect(events.filter(([kind]) => kind === "open")).toEqual([["open", "C:\\Chrome\\chrome.exe", layout.crx]]);
    const edgeStep = next.find((step) => step.startsWith("Edge"));
    expect(edgeStep).toContain("edge://policy");
    expect(edgeStep).toContain(layout.crx);
  });

  test("opens nothing when asked not to, and says where the packed extension is", async () => {
    const next = await install(userSystem([edge(true)]), false);

    expect(events).toEqual([]);
    expect(next[0]).toContain(layout.crx);
  });
});
