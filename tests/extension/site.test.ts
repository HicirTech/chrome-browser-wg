import { describe, expect, test } from "bun:test";

import { siteOf } from "../../src/extension/shared/site";

describe("siteOf", () => {
  type SiteCase = [url: string | undefined, site: string | null];

  test.each<SiteCase>([
    ["https://www.example.co.uk/path", "example.co.uk"],
    ["https://jellyfin.home.example.net/web/", "example.net"],
    ["https://someone.github.io/page", "someone.github.io"],
    ["http://192.0.2.10:8080/", "192.0.2.10"],
    ["http://intranet/", "intranet"],
    ["chrome://extensions/", null],
    ["file:///C:/notes.txt", null],
    ["http://localhost:3000/", null],
    ["http://app.localhost/", null],
    ["http://127.0.0.1/", null],
    ["not a url", null],
    [undefined, null],
  ])("maps %p to %p", (url, site) => {
    expect(siteOf(url)).toBe(site);
  });
});
