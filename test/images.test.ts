import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchProductPhoto, isPlaceholderImage, isSafeUrl, productImageFromHtml, readCachedImage } from "../server/images.js";
import * as network from "../server/safe-fetch.js";

const page = "https://roaster.coffee/products/kii-aa";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("productImageFromHtml", () => {
  it("reads Open Graph images, resolving relative URLs", () => {
    const html = `<head><meta property="og:image" content="//cdn.shop.coffee/files/kii.jpg?v=1&amp;w=1200"></head>`;
    expect(productImageFromHtml(html, page)).toBe("https://cdn.shop.coffee/files/kii.jpg?v=1&w=1200");
  });

  it("handles content-before-property attribute order and twitter cards", () => {
    expect(productImageFromHtml(`<meta content="https://a.coffee/x.png" name="twitter:image">`, page)).toBe("https://a.coffee/x.png");
  });

  it("prefers the JSON-LD Product image over a generic share image", () => {
    const html = `<meta property="og:image" content="https://a.coffee/logo.png">
      <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","name":"Kii","image":[{"url":"https://a.coffee/kii-bag.jpg"}]}]}</script>`;
    expect(productImageFromHtml(html, page)).toBe("https://a.coffee/kii-bag.jpg");
  });

  it("returns null when there is no image", () => {
    expect(productImageFromHtml("<html><body>hi</body></html>", page)).toBeNull();
  });
});

describe("fetchProductPhoto", () => {
  it("resolves image metadata against the final page and refreshes cached bytes at a new path", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "crema-image-test-"));
    vi.stubEnv("CREMA_IMAGES", dir);
    const redirected = "https://shop.coffee/coffee/kii/";
    const imageUrl = `${redirected}bag.png`;
    let contents = "original";
    const fetch = vi.spyOn(network, "safeFetch").mockImplementation(async (url) => {
      if (url === page) return { status: 200, url: redirected, type: "text/html", body: Buffer.from(`<meta property="og:image" content="bag.png">`) };
      expect(url).toBe(imageUrl);
      return { status: 200, url, type: "image/png", body: Buffer.from(contents) };
    });
    try {
      const first = await fetchProductPhoto([page]);
      expect(first).toMatchObject({ status: "found", imageUrl });
      expect(await fetchProductPhoto([page])).toEqual(first);
      contents = "replacement";
      const next = await fetchProductPhoto([page]);
      expect(next).toMatchObject({ status: "found", imageUrl });
      expect(next).not.toEqual(first);
      if (next.status !== "found") throw new Error("image wasn't cached");
      expect((await readCachedImage(path.basename(next.path)))?.data.toString()).toBe("replacement");
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([page, imageUrl, page, imageUrl, page, imageUrl]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("distinguishes empty metadata from page and image failures and logs only the host and error class", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const signed = "https://cdn.coffee/pack.png?signature=secret";
    const fetch = vi.spyOn(network, "safeFetch");
    fetch.mockResolvedValueOnce({ status: 200, url: page, type: "text/html", body: Buffer.from("<p>No image</p>") });
    expect(await fetchProductPhoto([page])).toEqual({ status: "missing" });
    fetch.mockRejectedValueOnce(Object.assign(new Error(`socket hang up at ${page}?key=secret`), { code: "ECONNRESET" }));
    expect(await fetchProductPhoto([page])).toEqual({ status: "failed" });
    fetch.mockResolvedValueOnce({ status: 200, url: page, type: "text/html", body: Buffer.from(`<meta property="og:image" content="${signed}">`) });
    fetch.mockResolvedValueOnce({ status: 403, url: signed, type: "text/html", body: Buffer.alloc(0) });
    expect(await fetchProductPhoto([page])).toEqual({ status: "refused" });
    expect(warn.mock.calls).toEqual([
      ["Product image lookup failed", "roaster.coffee", "ECONNRESET"],
      ["Image cache failed", "cdn.coffee", "HTTP 403"],
    ]);
  });

  it.each([403, 429])("says the shop refused when it answers %s", async (status) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(network, "safeFetch").mockImplementation(async (url) => ({ status, url, type: "text/html", body: Buffer.alloc(0) }));
    expect(await fetchProductPhoto([page])).toEqual({ status: "refused" });
  });

  it("doesn't call a dead page a refusal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(network, "safeFetch").mockImplementation(async (url) => ({ status: 404, url, type: "text/html", body: Buffer.alloc(0) }));
    expect(await fetchProductPhoto([page])).toEqual({ status: "failed" });
  });

  it("tries the page's next picture when the first one can't be downloaded", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "crema-image-test-"));
    vi.stubEnv("CREMA_IMAGES", dir);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const gone = "https://roaster.coffee/files/gone.jpg", good = "https://roaster.coffee/files/bag.jpg";
    const html = `<meta property="og:image" content="${good.replace("https", "http")}"><meta property="og:image:secure_url" content="${good}">
      <script type="application/ld+json">{"@type":"Product","image":["${gone}"]}</script>`;
    const fetch = vi.spyOn(network, "safeFetch").mockImplementation(async (url) => {
      if (url === page) return { status: 200, url, type: "text/html", body: Buffer.from(html) };
      if (url === gone) return { status: 404, url, type: "text/html", body: Buffer.alloc(0) };
      return { status: 200, url, type: "image/jpeg", body: Buffer.from("bag") };
    });
    try {
      expect(await fetchProductPhoto([page])).toMatchObject({ status: "found", imageUrl: good });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([page, gone, good]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("logs why the photo couldn't be saved", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "crema-image-test-"));
    await writeFile(path.join(dir, "file"), "");
    vi.stubEnv("CREMA_IMAGES", path.join(dir, "file", "images"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(network, "safeFetch").mockImplementation(async (url) => url === page
      ? { status: 200, url, type: "text/html", body: Buffer.from(`<meta property="og:image" content="https://roaster.coffee/bag.jpg">`) }
      : { status: 200, url, type: "image/jpeg", body: Buffer.from("bag") });
    try {
      expect(await fetchProductPhoto([page])).toEqual({ status: "failed" });
      expect(warn.mock.calls).toEqual([["Image cache failed", "roaster.coffee", "ENOTDIR"]]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("isSafeUrl", () => {
  it("allows public https", () => expect(isSafeUrl("https://cdn.shopify.com/a.jpg")).toBe(true));
  it.each(["http://localhost/x", "http://192.168.1.4/x", "http://10.0.0.2/x", "file:///etc/passwd", "http://tablet.local/x", "https://roaster.example/x", "http://[::1]/x"])(
    "blocks %s",
    (u) => expect(isSafeUrl(u)).toBe(false),
  );
});

import { withTemperature } from "../server/recommend/local.js";
describe("withTemperature", () => {
  it("shifts every step, keeping the curve", () => {
    const p = withTemperature({ steps: [{ temperature: "83.5" }, { temperature: 83.5 }, { temperature: "67.5" }] }, 86);
    expect((p.steps as { temperature: number }[]).map((s) => s.temperature)).toEqual([86, 86, 70]);
  });
  it("leaves profiles without steps alone", () => {
    expect(withTemperature({ title: "x" }, 90)).toEqual({ title: "x" });
  });
});

describe("isPlaceholderImage", () => {
  it.each([
    "https://roaster.coffee/cdn/shop/t/4/assets/placeholder.jpg",
    "https://shop.coffee/wp-content/uploads/woocommerce-placeholder-600x600.png",
    "https://shop.coffee/img/no-image.png",
    "https://shop.coffee/img/NoImage.jpg",
    "https://shop.coffee/images/image-coming-soon.jpg",
    "https://shop.coffee/default-product.png",
  ])("flags %s", (u) => expect(isPlaceholderImage(u)).toBe(true));
  it.each([
    "https://cdn.shopify.com/s/files/1/0/files/gogogu-250g.jpg?v=1",
    "https://roaster.coffee/products/kii-aa.png",
    "not a url",
  ])("keeps %s", (u) => expect(isPlaceholderImage(u)).toBe(false));
});

describe("withTemperature on a full profile", () => {
  // Hand-written in Decaid's profile shape: limits, exits, sensors, pumps and fields
  // Crema doesn't know must all come back as they went in; only temperatures move.
  const profile = {
    version: "2", title: "Test Lever", author: "Crema tests", notes: "keep me", beverage_type: "espresso",
    target_weight: 36, target_volume: 0, tank_temperature: 0, lang: "en", legacy_profile_type: "settings_2c",
    unknown_future_field: { nested: [1, 2, 3] },
    steps: [
      { name: "fill", temperature: "88.0", sensor: "coffee", pump: "flow", transition: "fast", pressure: "0", flow: "8", seconds: "25", volume: "100",
        exit: { type: "pressure", condition: "over", value: "4" }, limiter: { value: "1", range: "0.6" } },
      { name: "hold", temperature: 90.5, sensor: "water", pump: "pressure", transition: "smooth", pressure: 8.6, seconds: 10, weight: 0 },
      { name: "decline", temperature: 86, sensor: "coffee", pump: "pressure", transition: "smooth", pressure: 6, seconds: 30,
        exit: { type: "flow", condition: "under", value: 1.5 }, limiter: { value: 2.5, range: 0.6 } },
    ],
  };
  it("shifts every step's temperature by the same amount", () => {
    const out = withTemperature(profile, 92) as typeof profile;
    expect(out.steps.map((st) => Number(st.temperature))).toEqual([92, 94.5, 90]);
  });
  it("leaves every other field, nested or unknown, exactly as it was", () => {
    const out = withTemperature(profile, 92) as typeof profile;
    const strip = (p: typeof profile) => ({ ...p, steps: p.steps.map(({ temperature, ...rest }) => rest) });
    expect(strip(out)).toEqual(strip(profile));
    expect(profile.steps[0].temperature).toBe("88.0"); // the input isn't changed
  });
  it("is a no-op at the same temperature", () => {
    expect((withTemperature(profile, 88) as typeof profile).steps.map((st) => Number(st.temperature))).toEqual([88, 90.5, 86]);
  });
});
