import { describe, expect, test } from "bun:test";

import {
  disableSite,
  enableSite,
  INITIAL_ROUTING_STATE,
  isSiteRouted,
  needsTunnel,
  parseRoutingState,
  routedSites,
  setMode,
  tabClosed,
  tabShowedSite,
} from "../../src/extension/background/routing-state";

describe("routing state", () => {
  test("a site stays on until the last tab that held it closes", () => {
    const enabled = enableSite(INITIAL_ROUTING_STATE, "example.com", [1, 2]);

    const oneClosed = tabClosed(enabled, 1);
    const bothClosed = tabClosed(oneClosed, 2);

    expect(isSiteRouted(oneClosed, "example.com")).toBe(true);
    expect(isSiteRouted(bothClosed, "example.com")).toBe(false);
    expect(needsTunnel(bothClosed)).toBe(false);
  });

  test("a tab that shows a routed site later also holds it on", () => {
    const enabled = enableSite(INITIAL_ROUTING_STATE, "example.com", [1]);

    const shown = tabShowedSite(enabled, 3, "example.com");

    expect(isSiteRouted(tabClosed(shown, 1), "example.com")).toBe(true);
    expect(tabShowedSite(enabled, 3, "other.test")).toBe(enabled);
  });

  test("switching a site off drops it whatever tabs hold it", () => {
    const enabled = enableSite(enableSite(INITIAL_ROUTING_STATE, "b.test", [1]), "a.test", [1]);

    const disabled = disableSite(enabled, "b.test");

    expect(routedSites(enabled)).toEqual(["a.test", "b.test"]);
    expect(routedSites(disabled)).toEqual(["a.test"]);
  });

  test("global mode routes every site and needs the tunnel with no site on", () => {
    const global = setMode(INITIAL_ROUTING_STATE, "global");

    expect(isSiteRouted(global, "anything.test")).toBe(true);
    expect(needsTunnel(global)).toBe(true);
    expect(setMode(global, "global")).toBe(global);
  });

  test("closing a tab that holds nothing leaves the state as it was", () => {
    const enabled = enableSite(INITIAL_ROUTING_STATE, "example.com", [1]);

    expect(tabClosed(enabled, 9)).toBe(enabled);
  });

  test("reads back a stored state and falls back on anything malformed", () => {
    const stored = enableSite(setMode(INITIAL_ROUTING_STATE, "global"), "example.com", [4]);

    expect(parseRoutingState(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(parseRoutingState(undefined)).toBe(INITIAL_ROUTING_STATE);
    expect(parseRoutingState({ mode: "global", sites: { "example.com": ["x"] } })).toBe(INITIAL_ROUTING_STATE);
    expect(parseRoutingState({ mode: "other", sites: {} })).toBe(INITIAL_ROUTING_STATE);
  });
});
