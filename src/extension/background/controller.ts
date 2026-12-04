/** Owns the routing state, the host connection and Chrome's proxy setting. Every change runs through `serialize`, so a
 *  tab event never interleaves with a switch flip or a reconnect; the popup's state and the host's status are only
 *  read, so they do not wait behind a change, such as a connect waiting for its handshake. Routed sites fail closed:
 *  while the tunnel is not ready, or the browser has not cached the proxy's credentials yet, the PAC script sends them
 *  to a closed port rather than letting them go direct. */

import {
  PROXY_PRIMING_HOST,
  PROXY_PRIMING_STATUS,
  type HostStatus,
  type ProfileSummary,
  type ProxyEndpoint,
  type TunnelStatus,
} from "../../shared/host-protocol";
import type { PopupState, UiError } from "../shared/messages";
import { describeCause } from "../shared/messages";
import { siteOf } from "../shared/site";
import { refreshBadges, refreshTabBadge, type BadgeHealth } from "./badge";
import { HostRequestError, openHostConnection, requestOnce, type HostConnection } from "./host-client";
import { buildPacScript, type ProxyRoute } from "./pac";
import {
  disableSite,
  enableSite,
  INITIAL_ROUTING_STATE,
  needsTunnel,
  parseRoutingState,
  routedSites,
  setMode,
  tabClosed,
  tabShowedSite,
  type RoutingMode,
  type RoutingState,
} from "./routing-state";

const ROUTING_KEY = "routing";
/** The priming request never leaves the machine; this only bounds a browser too busy to answer it. */
const PRIMING_TIMEOUT_MS = 10 * 1000;
const CLOSED_ROUTE: ProxyRoute = { state: "closed" };

export interface ProxyChallenger {
  readonly host: string;
  readonly port: number;
}

export interface Controller {
  readonly popupState: () => Promise<PopupState>;
  readonly setSite: (site: string, tabId: number, enabled: boolean) => Promise<PopupState>;
  readonly setMode: (mode: RoutingMode) => Promise<PopupState>;
  readonly reconnect: () => Promise<PopupState>;
  readonly hostStatus: () => Promise<HostStatus>;
  readonly importProfile: (config: string) => Promise<ProfileSummary>;
  readonly deleteProfile: () => Promise<null>;
  readonly tabRemoved: (tabId: number) => Promise<void>;
  readonly tabNavigated: (tabId: number, url: string | undefined) => Promise<void>;
  /** Credentials for our own proxy; null for any other proxy that asks. */
  readonly proxyCredentials: (challenger: ProxyChallenger) => chrome.webRequest.AuthCredentials | null;
}

const toUiError = (cause: unknown): UiError =>
  cause instanceof HostRequestError ? cause.error : { code: "host_failed", detail: describeCause(cause) };

/** Has the browser cache the proxy's credentials before any other request reaches the proxy: this request meets the
 *  proxy's challenge, onAuthRequired answers it, and from then on the browser sends the credentials up front. Without
 *  it the first requests after the tunnel opens all meet the challenge, and the ones the browser makes for itself never
 *  reach onAuthRequired, so the browser asks the user to sign in to the proxy. */
const primeProxyCredentials = async (): Promise<void> => {
  const response = await fetch(`http://${PROXY_PRIMING_HOST}/`, {
    cache: "no-store",
    signal: AbortSignal.timeout(PRIMING_TIMEOUT_MS),
  });

  if (response.status !== PROXY_PRIMING_STATUS) {
    throw new Error(`the proxy answered the priming request with HTTP ${response.status}`);
  }
};

export const createController = (): Controller => {
  let routing: RoutingState = INITIAL_ROUTING_STATE;
  let host: HostConnection | null = null;
  let proxy: ProxyEndpoint | null = null;
  let tunnel: TunnelStatus | null = null;
  let hostError: UiError | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };

  const health = (): BadgeHealth =>
    needsTunnel(routing) && (proxy === null || tunnel?.state === "failed") ? "failing" : "healthy";

  const snapshot = (): PopupState => ({ mode: routing.mode, routedSites: routedSites(routing), tunnel, hostError });

  const setPac = (route: ProxyRoute): Promise<void> =>
    chrome.proxy.settings.set({
      scope: "regular",
      value: { mode: "pac_script", pacScript: { data: buildPacScript(routing.mode, routedSites(routing), route), mandatory: true } },
    });

  const closeHost = (): void => {
    host?.close();
    host = null;
    proxy = null;
    tunnel = null;
  };

  const onHostClosed = (error: UiError): void => {
    host = null;
    proxy = null;
    tunnel = null;
    hostError = error;
    void serialize(async () => {
      if (needsTunnel(routing)) {
        await setPac(CLOSED_ROUTE);
      }

      await refreshBadges(routing, health());
    });
  };

  /** The host closes its tunnel when the profile changes; reopen it if sites still need it. */
  const onTunnelStatus = (status: TunnelStatus): void => {
    tunnel = status;
    const reopen = status.state === "down" && needsTunnel(routing);

    if (reopen) {
      proxy = null;
    }

    void serialize(async () => (reopen ? applyRouting() : refreshBadges(routing, health())));
  };

  const connectTunnel = async (): Promise<void> => {
    try {
      host ??= openHostConnection(onTunnelStatus, onHostClosed);
      const endpoint = await host.request({ type: "connect" });
      // proxyCredentials answers the priming request's challenge from `proxy`.
      proxy = endpoint;
      await setPac({ state: "priming", proxy: endpoint });
      await primeProxyCredentials();
      hostError = null;
      await setPac({ state: "open", proxy: endpoint });
    } catch (cause) {
      proxy = null;
      hostError = toUiError(cause);
    }
  };

  const applyRouting = async (): Promise<void> => {
    await chrome.storage.session.set({ [ROUTING_KEY]: routing });

    if (!needsTunnel(routing)) {
      await chrome.proxy.settings.clear({ scope: "regular" });
      closeHost();
      hostError = null;
    } else {
      await setPac(proxy === null ? CLOSED_ROUTE : { state: "open", proxy });

      if (proxy === null) {
        await connectTunnel();
      }
    }

    await refreshBadges(routing, health());
  };

  /** A worker restarted mid-session finds its routing in session storage and reconnects; at browser start it finds
   *  none and clears the proxy setting a previous session left behind. */
  const loaded = chrome.storage.session.get(ROUTING_KEY).then((stored) => {
    routing = parseRoutingState(stored[ROUTING_KEY]);
  });
  const initialized = serialize(async () => {
    await loaded;
    await applyRouting();
  });

  const run = <T>(task: () => Promise<T>): Promise<T> => initialized.then(() => serialize(task));

  const updateRouting = (next: RoutingState): Promise<PopupState> =>
    run(async () => {
      routing = next;
      await applyRouting();
      return snapshot();
    });

  const setSiteRouting = (site: string, tabId: number, enabled: boolean): Promise<PopupState> =>
    run(async () => {
      if (enabled) {
        const tabs = await chrome.tabs.query({});
        const holders = tabs.flatMap((tab) => (tab.id !== undefined && siteOf(tab.url) === site ? [tab.id] : []));
        routing = enableSite(routing, site, [tabId, ...holders]);
      } else {
        routing = disableSite(routing, site);
      }

      await applyRouting();
      return snapshot();
    });

  const askHost = async <T>(request: (connection: HostConnection | null) => Promise<T>): Promise<T> => {
    try {
      return await request(host);
    } catch (cause) {
      throw new HostRequestError(toUiError(cause));
    }
  };

  const forwardToHost = <T>(request: (connection: HostConnection | null) => Promise<T>): Promise<T> => run(() => askHost(request));

  const tabNavigated = (tabId: number, url: string | undefined): Promise<void> =>
    run(async () => {
      const site = siteOf(url);
      const next = site === null ? routing : tabShowedSite(routing, tabId, site);

      if (next !== routing) {
        routing = next;
        await chrome.storage.session.set({ [ROUTING_KEY]: routing });
      }

      await refreshTabBadge(routing, health(), tabId, url);
    });

  const tabRemoved = (tabId: number): Promise<void> =>
    run(async () => {
      const next = tabClosed(routing, tabId);

      if (next !== routing) {
        routing = next;
        await applyRouting();
      }
    });

  const proxyCredentials = (challenger: ProxyChallenger): chrome.webRequest.AuthCredentials | null =>
    proxy !== null && challenger.host === proxy.host && challenger.port === proxy.port
      ? { username: proxy.username, password: proxy.password }
      : null;

  return {
    popupState: () => loaded.then(snapshot),
    setSite: setSiteRouting,
    setMode: (mode) => updateRouting(setMode(routing, mode)),
    reconnect: () => updateRouting(routing),
    hostStatus: () => askHost((connection) => connection?.request({ type: "status" }) ?? requestOnce({ type: "status" })),
    importProfile: (config) =>
      forwardToHost((connection) => connection?.request({ type: "importProfile", config }) ?? requestOnce({ type: "importProfile", config })),
    deleteProfile: () =>
      forwardToHost((connection) => connection?.request({ type: "deleteProfile" }) ?? requestOnce({ type: "deleteProfile" })),
    tabRemoved,
    tabNavigated,
    proxyCredentials,
  };
};
