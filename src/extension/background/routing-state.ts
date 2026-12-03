/** Which sites go through the tunnel and which tabs keep each one on. A site switched on in domains mode stays on
 *  until it is switched off or every tab that showed it while on has closed; global mode routes every site until
 *  it is switched off. The state lives in session storage, so none of it outlives the browser session. */

export type RoutingMode = "domains" | "global";

export interface RoutingState {
  readonly mode: RoutingMode;
  /** Routed site → ids of the tabs that hold it on. */
  readonly sites: Readonly<Record<string, readonly number[]>>;
}

export const INITIAL_ROUTING_STATE: RoutingState = { mode: "domains", sites: {} };

export const enableSite = (state: RoutingState, site: string, tabIds: readonly number[]): RoutingState => ({
  ...state,
  sites: { ...state.sites, [site]: [...new Set([...(state.sites[site] ?? []), ...tabIds])] },
});

export const disableSite = (state: RoutingState, site: string): RoutingState => {
  if (!(site in state.sites)) {
    return state;
  }

  return { ...state, sites: Object.fromEntries(Object.entries(state.sites).filter(([key]) => key !== site)) };
};

export const tabShowedSite = (state: RoutingState, tabId: number, site: string): RoutingState => {
  const holders = state.sites[site];

  if (holders === undefined || holders.includes(tabId)) {
    return state;
  }

  return { ...state, sites: { ...state.sites, [site]: [...holders, tabId] } };
};

export const tabClosed = (state: RoutingState, tabId: number): RoutingState => {
  if (!Object.values(state.sites).some((holders) => holders.includes(tabId))) {
    return state;
  }

  const sites = Object.entries(state.sites)
    .map(([site, holders]) => [site, holders.filter((holder) => holder !== tabId)] as const)
    .filter(([, holders]) => holders.length > 0);
  return { ...state, sites: Object.fromEntries(sites) };
};

export const setMode = (state: RoutingState, mode: RoutingMode): RoutingState =>
  state.mode === mode ? state : { ...state, mode };

export const routedSites = (state: RoutingState): string[] => Object.keys(state.sites).sort();

export const isSiteRouted = (state: RoutingState, site: string): boolean =>
  state.mode === "global" || site in state.sites;

export const needsTunnel = (state: RoutingState): boolean =>
  state.mode === "global" || Object.keys(state.sites).length > 0;

const isTabIdList = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => Number.isInteger(item));

/** Reads a stored state back; anything malformed yields the initial state. */
export const parseRoutingState = (value: unknown): RoutingState => {
  if (typeof value !== "object" || value === null) {
    return INITIAL_ROUTING_STATE;
  }

  const { mode, sites } = value as { mode?: unknown; sites?: unknown };
  const isValid =
    (mode === "domains" || mode === "global") &&
    typeof sites === "object" &&
    sites !== null &&
    Object.values(sites).every(isTabIdList);
  return isValid ? { mode, sites: sites as Record<string, number[]> } : INITIAL_ROUTING_STATE;
};
