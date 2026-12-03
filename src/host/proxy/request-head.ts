/** The request head a browser sends to an HTTP proxy: parsing, the credential check, the target it names, and the
 *  head a plain-HTTP request is forwarded with. */

import { timingSafeEqual } from "node:crypto";

export const MAX_HEAD_BYTES = 64 * 1024;
const HEAD_END = Buffer.from("\r\n\r\n");
const DEFAULT_HTTP_PORT = 80;

/** Headers that describe one hop and must not reach the origin (RFC 9110 section 7.6.1). */
const HOP_BY_HOP_HEADERS: readonly string[] = [
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
];

export interface RequestHead {
  readonly method: string;
  readonly target: string;
  readonly version: string;
  /** In arrival order, names as sent. */
  readonly headers: readonly (readonly [name: string, value: string])[];
  /** Bytes up to and including the blank line that ends the head. */
  readonly length: number;
}

export type ParsedHead = RequestHead | "incomplete" | "too_large" | "malformed";

export type ProxyTarget =
  | { readonly kind: "tunnel"; readonly host: string; readonly port: number }
  | { readonly kind: "forward"; readonly host: string; readonly port: number; readonly path: string };

const parseHeaders = (lines: readonly string[]): [string, string][] | null => {
  const headers: [string, string][] = [];

  for (const line of lines) {
    const colon = line.indexOf(":");

    if (colon <= 0) {
      return null;
    }

    headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }

  return headers;
};

export const parseRequestHead = (received: Buffer): ParsedHead => {
  const end = received.indexOf(HEAD_END);

  if (end < 0) {
    return received.byteLength > MAX_HEAD_BYTES ? "too_large" : "incomplete";
  }

  const [requestLine = "", ...headerLines] = received.subarray(0, end).toString("latin1").split("\r\n");
  const [, method, target, version] = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(requestLine) ?? [];
  const headers = parseHeaders(headerLines);

  if (method === undefined || target === undefined || version === undefined || headers === null) {
    return "malformed";
  }

  return { method, target, version, headers, length: end + HEAD_END.byteLength };
};

export const headerValue = (head: RequestHead, name: string): string | undefined =>
  head.headers.find(([key]) => key.toLowerCase() === name)?.[1];

export const basicAuthorization = (username: string, password: string): string =>
  `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

export const isAuthorized = (head: RequestHead, expectedAuthorization: string): boolean => {
  const presented = Buffer.from(headerValue(head, "proxy-authorization") ?? "");
  const expected = Buffer.from(expectedAuthorization);
  return presented.byteLength === expected.byteLength && timingSafeEqual(presented, expected);
};

const parseAuthority = (authority: string): { host: string; port: number } | null => {
  const [, host, portText] = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(authority) ?? /^([^\s:[\]]+):(\d{1,5})$/.exec(authority) ?? [];
  const port = Number(portText);
  return host !== undefined && port >= 1 && port <= 65535 ? { host, port } : null;
};

const parseAbsoluteHttpUrl = (target: string): URL | null => {
  try {
    const url = new URL(target);
    return url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
};

/** CONNECT names a tunnel; an absolute http:// URL names a request to forward; anything else is not proxied. */
export const targetOf = (head: RequestHead): ProxyTarget | null => {
  if (head.method === "CONNECT") {
    const authority = parseAuthority(head.target);
    return authority === null ? null : { kind: "tunnel", ...authority };
  }

  const url = parseAbsoluteHttpUrl(head.target);

  if (url === null) {
    return null;
  }

  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = url.port === "" ? DEFAULT_HTTP_PORT : Number(url.port);
  return { kind: "forward", host, port, path: `${url.pathname}${url.search}` };
};

/** The head for the origin: origin-form target, no hop-by-hop headers, and one request per connection. */
export const forwardedHead = (head: RequestHead, path: string): Buffer => {
  const listedInConnection = (headerValue(head, "connection") ?? "").split(",").map((name) => name.trim().toLowerCase());
  const dropped = new Set([...HOP_BY_HOP_HEADERS, ...listedInConnection]);
  const kept = head.headers.filter(([name]) => !dropped.has(name.toLowerCase()));
  const lines = [`${head.method} ${path} ${head.version}`, ...kept.map(([name, value]) => `${name}: ${value}`), "Connection: close"];
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
};
