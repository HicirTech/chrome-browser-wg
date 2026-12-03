import { describe, expect, test } from "bun:test";

import { createHostService, type HostServiceDependencies } from "../../src/host/host-service";
import type { ProfileStore } from "../../src/host/storage/profile-store";
import { TunnelError, type Tunnel } from "../../src/host/tunnel/tunnel";
import { generatePrivateKey } from "../../src/host/wireguard/crypto";
import type { HostRequestBody, HostResponse, TunnelStatusEvent } from "../../src/shared/host-protocol";

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const PRIVATE_KEY = base64(generatePrivateKey());
const CONFIG = [
  "[Interface]",
  `PrivateKey = ${PRIVATE_KEY}`,
  "Address = 10.8.0.5/24",
  "DNS = 10.8.0.1",
  "[Peer]",
  `PublicKey = ${base64(generatePrivateKey())}`,
  "AllowedIPs = 0.0.0.0/0",
  "Endpoint = vpn.example.test:51820",
].join("\n");

const fakeTunnel = (counters: { closed: number }): Tunnel => ({
  connect: () => Promise.reject(new Error("not used here")),
  stats: () => ({ receivedBytes: 10, sentBytes: 20, lastHandshakeAt: 30, hasSession: true }),
  close: () => {
    counters.closed += 1;
  },
});

const createFixture = (overrides: Partial<HostServiceDependencies> = {}) => {
  let storedText: string | null = null;
  const counters = { opened: 0, closed: 0, proxiesClosed: 0 };
  const events: TunnelStatusEvent[] = [];
  const store: ProfileStore = {
    load: async () => storedText,
    save: async (text) => {
      storedText = text;
    },
    remove: async () => {
      storedText = null;
    },
  };
  const service = createHostService({
    store,
    openTunnel: async () => {
      counters.opened += 1;
      return fakeTunnel(counters);
    },
    startProxy: async () => ({
      port: 4567,
      close: () => {
        counters.proxiesClosed += 1;
      },
    }),
    emit: (event) => events.push(event),
    log: () => undefined,
    ...overrides,
  });
  let nextId = 1;
  const send = (body: HostRequestBody): Promise<HostResponse> => service.handle({ ...body, id: nextId++ });
  return { service, send, counters, events, storedText: () => storedText };
};

const errorCode = (response: HostResponse): string | null => (response.ok ? null : response.error.code);

describe("host service", () => {
  test("reports no profile and a closed tunnel before anything is imported", async () => {
    const { send } = createFixture();

    const response = await send({ type: "status" });

    expect(response.ok && response.result).toMatchObject({ profile: null, tunnel: { state: "down" } });
  });

  test("refuses to connect without a profile", async () => {
    const { send } = createFixture();

    expect(errorCode(await send({ type: "connect" }))).toBe("no_profile");
  });

  test("refuses an invalid config and stores nothing", async () => {
    const fixture = createFixture();

    const response = await fixture.send({ type: "importProfile", config: "[Interface]\n" });

    expect(errorCode(response)).toBe("config_invalid");
    expect(fixture.storedText()).toBeNull();
  });

  test("stores a valid config and answers with a summary free of key material", async () => {
    const fixture = createFixture();

    const response = await fixture.send({ type: "importProfile", config: CONFIG });

    expect(response.ok && response.result).toMatchObject({ endpoint: "vpn.example.test:51820", addresses: ["10.8.0.5/24"] });
    expect(JSON.stringify(response)).not.toContain(PRIVATE_KEY);
    expect(fixture.storedText()).toBe(CONFIG);
  });

  test("opens one tunnel for concurrent connects and reuses it", async () => {
    const fixture = createFixture();
    await fixture.send({ type: "importProfile", config: CONFIG });

    const [first, second] = await Promise.all([fixture.send({ type: "connect" }), fixture.send({ type: "connect" })]);
    const third = await fixture.send({ type: "connect" });

    expect(fixture.counters.opened).toBe(1);
    expect(first.ok && first.result).toMatchObject({ host: "127.0.0.1", port: 4567, username: "wg-split" });
    expect(second.ok && second.result).toEqual(first.ok && first.result);
    expect(third.ok && third.result).toEqual(first.ok && first.result);
    expect(fixture.events.at(-1)?.status.state).toBe("up");
  });

  test("closes the open tunnel when a new profile is imported", async () => {
    const fixture = createFixture();
    await fixture.send({ type: "importProfile", config: CONFIG });
    await fixture.send({ type: "connect" });

    await fixture.send({ type: "importProfile", config: CONFIG });

    expect(fixture.counters.closed).toBe(1);
    expect(fixture.counters.proxiesClosed).toBe(1);
    expect(fixture.events.at(-1)?.status.state).toBe("down");
  });

  test("reports a handshake timeout as such", async () => {
    const fixture = createFixture({
      openTunnel: () => Promise.reject(new TunnelError("handshake_timeout", "no answer")),
    });
    await fixture.send({ type: "importProfile", config: CONFIG });

    const response = await fixture.send({ type: "connect" });

    expect(errorCode(response)).toBe("handshake_timeout");
    expect(fixture.events.at(-1)?.status).toMatchObject({ state: "failed", error: { code: "handshake_timeout" } });
  });
});
