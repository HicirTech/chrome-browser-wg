/** Answers the extension's requests. Owns at most one tunnel, and the proxy in front of it, for the life of the host
 *  process, and reports their state as `tunnelStatus` events. */

import { randomBytes } from "node:crypto";

import packageJson from "../../package.json";
import type {
  HostError,
  HostRequest,
  HostResponse,
  HostStatus,
  ProfileSummary,
  ProxyEndpoint,
  TunnelState,
  TunnelStatus,
  TunnelStatusEvent,
} from "../shared/host-protocol";
import { describeError } from "../shared/timeout";
import type { Log } from "./data-directory";
import { summarizeProfile } from "./profile-summary";
import type { Dial, ProxyServer } from "./proxy/http-proxy";
import { basicAuthorization } from "./proxy/request-head";
import type { ProfileStore } from "./storage/profile-store";
import { TunnelError, type Tunnel, type TunnelOptions } from "./tunnel/tunnel";
import { parseWgConfig, type WgConfig } from "./wg-config";
import type { PeerEvent } from "./wireguard/peer";

export const STATUS_INTERVAL_MS = 5 * 1000;
const PROXY_HOST = "127.0.0.1";
const PROXY_USERNAME = "wg-split";
const PROXY_PASSWORD_BYTES = 24;

export interface HostServiceDependencies {
  readonly store: ProfileStore;
  readonly openTunnel: (config: WgConfig, options: TunnelOptions) => Promise<Tunnel>;
  readonly startProxy: (dial: Dial, expectedAuthorization: string) => Promise<ProxyServer>;
  readonly emit: (event: TunnelStatusEvent) => void;
  readonly log: Log;
}

export interface HostService {
  readonly handle: (request: HostRequest) => Promise<HostResponse>;
  readonly shutdown: () => void;
}

class HostFailure extends Error {
  constructor(readonly error: HostError) {
    super(error.detail);
  }
}

interface ActiveTunnel {
  readonly tunnel: Tunnel;
  readonly proxy: ProxyServer;
  readonly endpoint: ProxyEndpoint;
  readonly statusTimer: ReturnType<typeof setInterval>;
}

const toHostError = (cause: unknown): HostError => {
  if (cause instanceof HostFailure) {
    return cause.error;
  }

  if (cause instanceof TunnelError && (cause.kind === "endpoint_unresolved" || cause.kind === "handshake_timeout")) {
    return { code: cause.kind, detail: cause.message };
  }

  return { code: "internal", detail: describeError(cause) };
};

export const createHostService = (dependencies: HostServiceDependencies): HostService => {
  const { store, log } = dependencies;
  let active: ActiveTunnel | null = null;
  let opening: Promise<ProxyEndpoint> | null = null;
  let state: TunnelState = "down";
  let lastError: HostError | null = null;

  const tunnelStatus = (): TunnelStatus => {
    const stats = active?.tunnel.stats();
    return {
      state,
      lastHandshakeAt: stats?.lastHandshakeAt ?? null,
      receivedBytes: stats?.receivedBytes ?? 0,
      sentBytes: stats?.sentBytes ?? 0,
      error: lastError,
    };
  };

  const publish = (next: TunnelState, error: HostError | null = null): void => {
    state = next;
    lastError = error;
    dependencies.emit({ type: "tunnelStatus", status: tunnelStatus() });
  };

  const onPeerEvent = (event: PeerEvent): void => {
    if (active === null) {
      return;
    }

    if (event.type === "handshakeCompleted") {
      publish("up");
    } else {
      publish("failed", { code: "handshake_timeout", detail: "the server stopped answering handshakes" });
    }
  };

  const loadConfigText = async (): Promise<string | null> => {
    try {
      return await store.load();
    } catch (cause) {
      throw new HostFailure({ code: "storage_failed", detail: `reading the profile failed: ${describeError(cause)}` });
    }
  };

  const loadConfig = async (): Promise<WgConfig> => {
    const text = await loadConfigText();

    if (text === null) {
      throw new HostFailure({ code: "no_profile", detail: "no WireGuard config has been imported" });
    }

    const parsed = parseWgConfig(text);

    if (!parsed.ok) {
      throw new HostFailure({ code: "config_invalid", detail: parsed.error });
    }

    return parsed.config;
  };

  const startActive = async (config: WgConfig): Promise<ActiveTunnel> => {
    const tunnel = await dependencies.openTunnel(config, { onPeerEvent, log });
    const password = randomBytes(PROXY_PASSWORD_BYTES).toString("base64url");

    try {
      const proxy = await dependencies.startProxy(tunnel.connect, basicAuthorization(PROXY_USERNAME, password));
      const endpoint = { host: PROXY_HOST, port: proxy.port, username: PROXY_USERNAME, password };
      const statusTimer = setInterval(() => dependencies.emit({ type: "tunnelStatus", status: tunnelStatus() }), STATUS_INTERVAL_MS);
      return { tunnel, proxy, endpoint, statusTimer };
    } catch (cause) {
      tunnel.close();
      throw cause;
    }
  };

  const open = async (): Promise<ProxyEndpoint> => {
    const config = await loadConfig();
    publish("connecting");

    try {
      active = await startActive(config);
      publish("up");
      log("host: tunnel up");
      return active.endpoint;
    } catch (cause) {
      const error = toHostError(cause);
      log(`host: connect failed: ${error.detail}`);
      publish("failed", error);
      throw new HostFailure(error);
    }
  };

  /** Idempotent: a second request while the first is opening waits for the same tunnel. */
  const connect = (): Promise<ProxyEndpoint> => {
    if (active !== null) {
      return Promise.resolve(active.endpoint);
    }

    opening ??= open().finally(() => {
      opening = null;
    });
    return opening;
  };

  const closeActive = (): void => {
    if (active === null) {
      return;
    }

    clearInterval(active.statusTimer);
    active.proxy.close();
    active.tunnel.close();
    active = null;
    publish("down");
    log("host: tunnel closed");
  };

  const status = async (): Promise<HostStatus> => {
    const text = await loadConfigText();
    const parsed = text === null ? null : parseWgConfig(text);
    const profile: ProfileSummary | null = parsed?.ok === true ? summarizeProfile(parsed.config) : null;
    return { version: packageJson.version, profile, tunnel: tunnelStatus() };
  };

  /** A new or removed profile ends the tunnel built from the old one; the extension reconnects when it needs to. */
  const importProfile = async (configText: string): Promise<ProfileSummary> => {
    const parsed = parseWgConfig(configText);

    if (!parsed.ok) {
      throw new HostFailure({ code: "config_invalid", detail: parsed.error });
    }

    try {
      await store.save(configText);
    } catch (cause) {
      throw new HostFailure({ code: "storage_failed", detail: `saving the profile failed: ${describeError(cause)}` });
    }

    closeActive();
    return summarizeProfile(parsed.config);
  };

  const deleteProfile = async (): Promise<null> => {
    closeActive();
    await store.remove();
    return null;
  };

  const dispatch = (request: HostRequest): Promise<unknown> => {
    switch (request.type) {
      case "status":
        return status();
      case "importProfile":
        return importProfile(request.config);
      case "deleteProfile":
        return deleteProfile();
      case "connect":
        return connect();
      case "disconnect":
        closeActive();
        return Promise.resolve(null);
    }
  };

  const handle = async (request: HostRequest): Promise<HostResponse> => {
    try {
      return { id: request.id, ok: true, result: await dispatch(request) };
    } catch (cause) {
      const error = toHostError(cause);

      if (error.code === "internal") {
        log(`host: ${request.type} failed: ${error.detail}`);
      }

      return { id: request.id, ok: false, error };
    }
  };

  return { handle, shutdown: closeActive };
};
