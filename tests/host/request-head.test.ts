import { describe, expect, test } from "bun:test";

import {
  basicAuthorization,
  forwardedHead,
  isAuthorized,
  MAX_HEAD_BYTES,
  parseRequestHead,
  targetOf,
  type ParsedHead,
  type RequestHead,
} from "../../src/host/proxy/request-head";

const head = (text: string): RequestHead => {
  const parsed = parseRequestHead(Buffer.from(text, "latin1"));

  if (typeof parsed === "string") {
    throw new Error(`expected a head, got ${parsed}`);
  }

  return parsed;
};

describe("parseRequestHead", () => {
  test("reads the request line and headers, and measures the head", () => {
    const text = "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n";

    const parsed = head(`${text}early bytes`);

    expect(parsed).toEqual({
      method: "CONNECT",
      target: "example.com:443",
      version: "HTTP/1.1",
      headers: [["Host", "example.com:443"]],
      length: text.length,
    });
  });

  type StateCase = [label: string, text: string, state: Exclude<ParsedHead, RequestHead>];

  test.each<StateCase>([
    ["no blank line yet", "CONNECT example.com:443 HTTP/1.1\r\nHost: x", "incomplete"],
    ["a bad request line", "HELLO\r\n\r\n", "malformed"],
    ["a header without a colon", "GET http://a/ HTTP/1.1\r\nbroken\r\n\r\n", "malformed"],
    ["too much without a blank line", "x".repeat(MAX_HEAD_BYTES + 1), "too_large"],
  ])("reports %s", (_label, text, state) => {
    expect(parseRequestHead(Buffer.from(text, "latin1"))).toBe(state);
  });
});

describe("isAuthorized", () => {
  const expected = basicAuthorization("wg-split", "secret");

  test("accepts only the exact credentials", () => {
    expect(isAuthorized(head(`CONNECT a:1 HTTP/1.1\r\nProxy-Authorization: ${expected}\r\n\r\n`), expected)).toBe(true);
    expect(isAuthorized(head(`CONNECT a:1 HTTP/1.1\r\nProxy-Authorization: ${basicAuthorization("wg-split", "guess")}\r\n\r\n`), expected)).toBe(false);
    expect(isAuthorized(head("CONNECT a:1 HTTP/1.1\r\n\r\n"), expected)).toBe(false);
  });
});

describe("targetOf", () => {
  type TargetCase = [label: string, requestLine: string, target: ReturnType<typeof targetOf>];

  test.each<TargetCase>([
    ["a CONNECT authority", "CONNECT example.com:443 HTTP/1.1", { kind: "tunnel", host: "example.com", port: 443 }],
    ["a bracketed IPv6 authority", "CONNECT [2001:db8::1]:443 HTTP/1.1", { kind: "tunnel", host: "2001:db8::1", port: 443 }],
    ["an absolute http URL", "GET http://Example.com/a?b=1 HTTP/1.1", { kind: "forward", host: "example.com", port: 80, path: "/a?b=1" }],
    ["an explicit port", "GET http://example.com:8080/ HTTP/1.1", { kind: "forward", host: "example.com", port: 8080, path: "/" }],
    ["an https URL, which browsers tunnel instead", "GET https://example.com/ HTTP/1.1", null],
    ["an origin-form target", "GET / HTTP/1.1", null],
    ["a CONNECT without a port", "CONNECT example.com HTTP/1.1", null],
  ])("handles %s", (_label, requestLine, target) => {
    expect(targetOf(head(`${requestLine}\r\n\r\n`))).toEqual(target);
  });
});

describe("forwardedHead", () => {
  test("sends the origin-form target without hop-by-hop headers, one request per connection", () => {
    const request = head(
      "GET http://example.com/a?b=1 HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic eA==\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive, X-Trace\r\nX-Trace: 1\r\nAccept: */*\r\n\r\n",
    );

    const forwarded = forwardedHead(request, "/a?b=1").toString("latin1");

    expect(forwarded).toBe("GET /a?b=1 HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\nConnection: close\r\n\r\n");
  });
});
