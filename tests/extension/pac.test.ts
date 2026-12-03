import { describe, expect, test } from "bun:test";

import { buildPacScript, CLOSED_PROXY } from "../../src/extension/background/pac";

const PROXY = { host: "127.0.0.1", port: 4567 };
const ROUTED = "PROXY 127.0.0.1:4567";

/** Runs a PAC script with the two helpers it uses, implemented as browsers define them. */
const evaluate = (script: string): ((url: string, host: string) => string) => {
  const dnsDomainIs = (host: string, domain: string): boolean => host.endsWith(domain);
  const shExpMatch = (text: string, pattern: string): boolean =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`).test(text);
  return new Function("dnsDomainIs", "shExpMatch", `${script}\nreturn FindProxyForURL;`)(dnsDomainIs, shExpMatch);
};

const decide = (script: string, host: string): string => evaluate(script)(`https://${host}/`, host);

describe("buildPacScript", () => {
  type HostCase = [host: string, decision: string];

  test.each<HostCase>([
    ["example.com", ROUTED],
    ["www.example.com", ROUTED],
    ["WWW.EXAMPLE.COM", ROUTED],
    ["notexample.com", "DIRECT"],
    ["example.com.evil.test", "DIRECT"],
    ["other.test", "DIRECT"],
  ])("in domains mode sends %p to %p", (host, decision) => {
    expect(decide(buildPacScript("domains", ["example.com"], PROXY), host)).toBe(decision);
  });

  test("in global mode sends every host through the tunnel", () => {
    const script = buildPacScript("global", [], PROXY);

    expect(decide(script, "anything.test")).toBe(ROUTED);
  });

  test.each(["localhost", "app.localhost", "127.0.0.1", "::1"])("never routes the loopback host %p", (host) => {
    expect(decide(buildPacScript("global", [], PROXY), host)).toBe("DIRECT");
  });

  test("fails routed hosts closed while the tunnel has no proxy yet", () => {
    const script = buildPacScript("domains", ["example.com"], null);

    expect(decide(script, "example.com")).toBe(CLOSED_PROXY);
    expect(decide(script, "other.test")).toBe("DIRECT");
  });

  test("treats a site name as data, not as code", () => {
    const script = buildPacScript("domains", ['a"; return "PROXY evil:1'], PROXY);

    expect(decide(script, "other.test")).toBe("DIRECT");
  });
});
