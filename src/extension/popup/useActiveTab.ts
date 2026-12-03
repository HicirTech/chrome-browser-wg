import { useEffect, useState } from "react";

import { siteOf } from "../shared/site";

export interface ActiveTab {
  readonly id: number;
  readonly url: string | undefined;
}

export const useActiveTab = (): ActiveTab | null => {
  const [tab, setTab] = useState<ActiveTab | null>(null);

  useEffect(() => {
    void chrome.tabs.query({ active: true, currentWindow: true }).then(([active]) => {
      setTab(active?.id === undefined ? null : { id: active.id, url: active.url });
    });
  }, []);

  return tab;
};

/** Sites whose resources the page loaded, besides its own; empty for pages the extension may not script. */
const listPageSites = async (tabId: number, site: string): Promise<string[]> => {
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => performance.getEntriesByType("resource").map((entry) => entry.name),
    });
    const urls: unknown = injection?.result;
    const sites = Array.isArray(urls) ? urls.map((url) => siteOf(String(url))) : [];
    return [...new Set(sites.filter((other): other is string => other !== null && other !== site))].sort();
  } catch {
    return [];
  }
};

export const usePageSites = (tab: ActiveTab | null, site: string | null): readonly string[] => {
  const [sites, setSites] = useState<readonly string[]>([]);

  useEffect(() => {
    if (tab === null || site === null) {
      return;
    }

    let isCurrent = true;
    void listPageSites(tab.id, site).then((found) => isCurrent && setSites(found));
    return () => {
      isCurrent = false;
    };
  }, [tab, site]);

  return sites;
};
