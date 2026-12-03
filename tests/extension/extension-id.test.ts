import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import manifest from "../../src/extension/manifest.json";
import { hostManifest } from "../../src/host/registration";
import { EXTENSION_ID } from "../../src/shared/extension-id";
import { HOST_NAME } from "../../src/shared/host-protocol";

/** Chrome's ID for an extension key: the first 16 bytes of SHA-256 over the key, each hex digit mapped to a-p. */
const extensionIdOf = (base64Key: string): string =>
  [...createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("hex").slice(0, 32)]
    .map((digit) => String.fromCharCode("a".charCodeAt(0) + Number.parseInt(digit, 16)))
    .join("");

describe("extension identity", () => {
  test("the manifest key yields EXTENSION_ID", () => {
    expect(extensionIdOf(manifest.key)).toBe(EXTENSION_ID);
  });

  test("the host manifest lets only that extension start the host", () => {
    expect(hostManifest("C:\\wg-split\\wg-split-host.exe")).toEqual({
      name: HOST_NAME,
      description: expect.any(String),
      path: "C:\\wg-split\\wg-split-host.exe",
      type: "stdio",
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
    });
  });
});
