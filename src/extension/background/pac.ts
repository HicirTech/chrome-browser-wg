/** Builds the PAC script Chrome runs for every request. Hosts are matched as strings and never resolved, so the
 *  names of routed sites are only ever looked up inside the tunnel. */

import { PROXY_PRIMING_HOST } from "../../shared/host-protocol";
import type { RoutingMode } from "./routing-state";

export interface PacProxy {
  readonly host: string;
  readonly port: number;
}

/** Where routed requests go. They fail closed while there is no proxy, and while the browser has not cached the
 *  proxy's credentials yet; then only the priming request reaches the proxy. */
export type ProxyRoute =
  | { readonly state: "closed" }
  | { readonly state: "priming"; readonly proxy: PacProxy }
  | { readonly state: "open"; readonly proxy: PacProxy };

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

const directive = (proxy: PacProxy): string => `PROXY ${proxy.host}:${proxy.port}`;

export const buildPacScript = (mode: RoutingMode, sites: readonly string[], route: ProxyRoute): string => {
  const routed = JSON.stringify(route.state === "open" ? directive(route.proxy) : CLOSED_PROXY);
  const decision = mode === "global" ? [`  return ${routed};`] : siteDecision(sites, routed);
  const priming =
    route.state === "closed" ? [] : [`  if (host === ${JSON.stringify(PROXY_PRIMING_HOST)}) return ${JSON.stringify(directive(route.proxy))};`];

  return [
    "function FindProxyForURL(url, host) {",
    "  host = host.toLowerCase();",
    `  if (${LOOPBACK_TEST}) return "DIRECT";`,
    ...priming,
    ...decision,
    "}",
  ].join("\n");
};
