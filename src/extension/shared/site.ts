import { getDomain } from "tldts";

const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || host.endsWith(".localhost") || host.startsWith("127.") || host === "[::1]";

const parseUrl = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

/** The unit a switch turns on: the registrable domain (www.example.co.uk → example.co.uk), or the bare host for IP
 *  addresses and single-label names. null for pages that cannot be proxied: other schemes and loopback. */
export const siteOf = (url: string | undefined): string | null => {
  const parsed = url === undefined ? null : parseUrl(url);

  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  return isLoopbackHost(host) ? null : (getDomain(host, { allowPrivateDomains: true }) ?? host);
};
