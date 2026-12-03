/** Builds the PAC script Chrome runs for every request. Hosts are matched as strings and never resolved, so the
 *  names of routed sites are only ever looked up inside the tunnel. */

import type { RoutingMode } from "./routing-state";

export interface PacProxy {
  readonly host: string;
  readonly port: number;
}

/** Nothing listens on the discard port, so while the tunnel starts routed requests fail instead of going direct. */
export const CLOSED_PROXY = "PROXY 127.0.0.1:9";

const LOOPBACK_TEST = [
  'host === "localhost"',
  'dnsDomainIs(host, ".localhost")',
  'shExpMatch(host, "127.*")',
  'host === "::1"',
  'host === "[::1]"',
].join(" || ");

const siteDecision = (sites: readonly string[], route: string): string[] => [
  `  var sites = ${JSON.stringify(sites)};`,
  "  for (var i = 0; i < sites.length; i++) {",
  `    if (host === sites[i] || dnsDomainIs(host, "." + sites[i])) return ${route};`,
  "  }",
  '  return "DIRECT";',
];

/** `proxy` is null while the tunnel is not ready; routed requests then fail closed. */
export const buildPacScript = (mode: RoutingMode, sites: readonly string[], proxy: PacProxy | null): string => {
  const route = JSON.stringify(proxy === null ? CLOSED_PROXY : `PROXY ${proxy.host}:${proxy.port}`);
  const decision = mode === "global" ? [`  return ${route};`] : siteDecision(sites, route);

  return [
    "function FindProxyForURL(url, host) {",
    "  host = host.toLowerCase();",
    `  if (${LOOPBACK_TEST}) return "DIRECT";`,
    ...decision,
    "}",
  ].join("\n");
};
