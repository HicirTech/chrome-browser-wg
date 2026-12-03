/** The toolbar badge: "VPN" on tabs whose site is routed, "ALL" in global mode, "!" while routing is wanted but the
 *  tunnel is missing or failing. Every tab gets its text explicitly; the global text covers tabs opened since. */

import { siteOf } from "../shared/site";
import { isSiteRouted, type RoutingState } from "./routing-state";

const ROUTED_COLOUR = "#00796b";
const FAILING_COLOUR = "#c62828";

export type BadgeHealth = "healthy" | "failing";

const badgeText = (routing: RoutingState, health: BadgeHealth, url: string | undefined): string => {
  if (health === "failing") {
    return "!";
  }

  if (routing.mode === "global") {
    return "ALL";
  }

  const site = siteOf(url);
  return site !== null && isSiteRouted(routing, site) ? "VPN" : "";
};

export const refreshTabBadge = async (
  routing: RoutingState,
  health: BadgeHealth,
  tabId: number,
  url: string | undefined,
): Promise<void> => {
  await chrome.action.setBadgeText({ tabId, text: badgeText(routing, health, url) });
};

export const refreshBadges = async (routing: RoutingState, health: BadgeHealth): Promise<void> => {
  await chrome.action.setBadgeBackgroundColor({ color: health === "failing" ? FAILING_COLOUR : ROUTED_COLOUR });
  await chrome.action.setBadgeText({ text: badgeText(routing, health, undefined) });
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.flatMap((tab) => (tab.id === undefined ? [] : [refreshTabBadge(routing, health, tab.id, tab.url)])),
  );
};
