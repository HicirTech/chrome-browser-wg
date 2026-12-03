import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProfileStore, type DataProtector } from "../../src/host/storage/profile-store";

/** Stands in for DPAPI; any reversible transform proves the store never writes plaintext. */
const xorProtector: DataProtector = {
  protect: (data) => data.map((byte) => byte ^ 0x5a),
  unprotect: (data) => data.map((byte) => byte ^ 0x5a),
};

const CONFIG = "[Interface]\nPrivateKey = synthetic\n";

describe("profile store", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "wg-split-store-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("has no profile until one is saved, and none after removal", async () => {
    const store = createProfileStore(directory, xorProtector);

    const before = await store.load();
    await store.save(CONFIG);
    const saved = await store.load();
    await store.remove();

    expect(before).toBeNull();
    expect(saved).toBe(CONFIG);
    expect(await store.load()).toBeNull();
  });

  test("writes only protected bytes to disk", async () => {
    await createProfileStore(directory, xorProtector).save(CONFIG);

    const onDisk = await Bun.file(join(directory, "profile.dat")).text();

    expect(onDisk).not.toContain("PrivateKey");
  });
});

describe.if(process.platform === "win32")("DPAPI", () => {
  test("unprotects what it protected, and the protected bytes differ", async () => {
    const { dpapiProtector } = await import("../../src/host/storage/dpapi");
    const plaintext = new TextEncoder().encode(CONFIG);

    const protectedBytes = dpapiProtector.protect(plaintext);

    expect(Buffer.from(protectedBytes).includes(Buffer.from("PrivateKey"))).toBe(false);
    expect(dpapiProtector.unprotect(protectedBytes)).toEqual(plaintext);
  });
});
