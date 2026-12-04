/** Resolves host names with the config's DNS servers, over UDP inside the tunnel, so no routed name leaks to the local
 *  network. Every query gets a socket of its own, closed when the query ends. */

import type { UdpSocket, UdpTransport } from "tcpip";

import { describeError, TimeoutError, withTimeout } from "../../shared/timeout";
import { encodeAddressQuery, readAddressAnswer, type AddressAnswer } from "../net/dns-message";
import { formatIpAddress } from "../net/ip-address";

export const DNS_TIMEOUT_MS = 5 * 1000;
/** Answers are kept for their TTL, but no longer than this. */
export const DNS_CACHE_MAX_MS = 60 * 1000;
const DNS_CACHE_MAX_ENTRIES = 1000;
const DNS_PORT = 53;

export class DnsLookupError extends Error {}

export type Resolve = (name: string) => Promise<string>;

type ServerAnswer = Exclude<AddressAnswer, { readonly kind: "unrelated" }>;

const randomQueryId = (): number => crypto.getRandomValues(new Uint16Array(1))[0] ?? 0;

/** Reads datagrams until one answers the query; datagrams from elsewhere or for other queries are skipped. */
const readAnswer = async (socket: UdpSocket, server: string, id: number, name: string): Promise<ServerAnswer> => {
  const reader = socket.readable.getReader();

  for (;;) {
    const { value, done } = await reader.read();

    if (done) {
      return { kind: "serverFailed", reason: "the socket closed" };
    }

    const answer = value.host === server && value.port === DNS_PORT ? readAddressAnswer(value.data, id, name) : null;

    if (answer !== null && answer.kind !== "unrelated") {
      return answer;
    }
  }
};

const askServer = async (
  udp: UdpTransport,
  server: string,
  query: Uint8Array,
  id: number,
  name: string,
  timeoutMs: number,
): Promise<ServerAnswer> => {
  const socket = await udp.open();

  try {
    const writer = socket.writable.getWriter();
    await writer.write({ host: server, port: DNS_PORT, data: query });
    writer.releaseLock();
    return await withTimeout(readAnswer(socket, server, id, name), timeoutMs, `DNS query to ${server}`);
  } catch (cause) {
    return { kind: "serverFailed", reason: cause instanceof TimeoutError ? `no answer within ${timeoutMs} ms` : describeError(cause) };
  } finally {
    await socket.close();
  }
};

/** Asks the servers in order until one answers. A name that does not exist, or has no IPv4 address, ends the lookup:
 *  another server would say the same. */
export const createResolver = (udp: UdpTransport, servers: readonly Uint8Array[], timeoutMs = DNS_TIMEOUT_MS): Resolve => {
  const serverAddresses = servers.map(formatIpAddress);
  const cache = new Map<string, { readonly address: string; readonly expiresAt: number }>();

  const remember = (key: string, address: string, ttlSeconds: number): void => {
    const lifetimeMs = Math.min(ttlSeconds * 1000, DNS_CACHE_MAX_MS);

    if (lifetimeMs <= 0) {
      return;
    }

    if (cache.size >= DNS_CACHE_MAX_ENTRIES) {
      cache.clear();
    }

    cache.set(key, { address, expiresAt: performance.now() + lifetimeMs });
  };

  return async (name: string): Promise<string> => {
    const key = name.toLowerCase();
    const cached = cache.get(key);

    if (cached !== undefined && cached.expiresAt > performance.now()) {
      return cached.address;
    }

    const id = randomQueryId();
    const query = encodeAddressQuery(id, name);

    if (query === null) {
      throw new DnsLookupError(`${name} is not a valid host name`);
    }

    const failures: string[] = [];

    for (const server of serverAddresses) {
      const answer = await askServer(udp, server, query, id, name, timeoutMs);

      if (answer.kind === "addresses") {
        const [address] = answer.addresses;
        remember(key, address, answer.ttlSeconds);
        return address;
      }

      if (answer.kind === "noAddress") {
        throw new DnsLookupError(answer.reason);
      }

      failures.push(`${server}: ${answer.reason}`);
    }

    throw new DnsLookupError(`no DNS server resolved ${name} (${failures.join("; ")})`);
  };
};
