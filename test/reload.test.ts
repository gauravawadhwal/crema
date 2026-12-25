import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../skin/app.js", import.meta.url), "utf8");
const reloadClean = source.slice(source.indexOf("function reloadClean("), source.indexOf("function connectSheet("));

/** Runs the skin's reloadClean() at `href` and returns the addresses that were really loaded
 *  and how often the page only scrolled. In Decaid's Android WebView (flutter_inappwebview with
 *  useShouldOverrideUrlLoading) every page-started load, reload() included, comes back as
 *  loadUrl(address), and Chromium only scrolls when just the #part could differ. */
function press(href: string, { decaid }: { decaid: boolean }) {
  let current = href;
  const loaded: string[] = [];
  let scrolled = 0;
  const bare = (u: string) => u.split("#")[0];
  const loadUrl = (to: string) => {
    if (to.includes("#") && bare(to) === bare(current)) { scrolled++; return; }
    current = to;
    loaded.push(to);
  };
  const location = {
    get href() { return current; },
    reload() { if (decaid) loadUrl(current); else loaded.push(current); },
    replace(to: unknown) { loadUrl(String(to)); },
  };
  const history = { replaceState(_s: unknown, _t: string, to: unknown) { current = String(to); } };
  runInNewContext(`${reloadClean}\nreloadClean();`, { URL, Date, location, history });
  return { loaded, scrolled };
}

describe("Reload", () => {
  for (const decaid of [true, false]) {
    const where = decaid ? "in Decaid's WebView" : "in a browser";
    it(`loads the page again from every view ${where}`, () => {
      for (const view of ["", "#brew", "#settings", "#shots"]) {
        for (const query of ["", "?_=1766648885000", "?full"]) {
          const { loaded, scrolled } = press(`http://localhost:25000/${query}${view}`, { decaid });
          expect(scrolled, `${query}${view} only scrolled`).toBe(0);
          expect(loaded).toHaveLength(1);
          expect(new URL(loaded[0]).hash).toBe(view); // back on the same view
        }
      }
    });
  }

  it("keeps the rest of the address, drops old connections and doesn't pile up", () => {
    const { loaded } = press("http://localhost:25000/?demo&server=http://a&decaid=http://b&_=1#settings", { decaid: true });
    const params = new URL(loaded[0]).searchParams;
    expect([...params.keys()].sort()).toEqual(["_", "demo"]);
    expect(params.get("_")).not.toBe("1");
  });
});
