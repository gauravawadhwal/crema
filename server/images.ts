import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isSafeUrl, PAGE_ACCEPT, safeFetch, UnsafeAddressError, warnFetchFailure } from "./safe-fetch.js";

/**
 * Roaster product photos. Most roaster shops (Shopify, WooCommerce, Squarespace)
 * publish a clean packshot in the page's Open Graph or JSON-LD metadata, so we
 * read that rather than asking a model to guess an image URL. The image is
 * downloaded and cached locally so the tablet and phone don't depend on the
 * roaster's site, and so the shelf still works offline.
 */

const MAX_BYTES = 8 * 1024 * 1024;
const TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };
// A page can list several pictures. Try a few, and don't start another one late: the
// app gives a refetch 30 seconds, and one download can take 12 of them.
const MAX_CANDIDATES = 3;
const LAST_START_MS = 15_000;
const IMAGE_ACCEPT = "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8";

type ProductPhoto = { status: "found"; imageUrl: string; path: string } | { status: "missing" | "failed" | "refused" | "unchecked" };
class UnexpectedStatusError extends Error {
  readonly status: number;
  constructor(status: number) { super(`HTTP ${status}`); this.status = status; }
}
class UnexpectedMediaTypeError extends Error {}
/** The shop answered, but won't serve Crema: it isn't a broken link or a network fault. */
const isRefusal = (error: unknown) => error instanceof UnexpectedStatusError && (error.status === 403 || error.status === 429);

export const imageDir = () => path.resolve(process.env.CREMA_IMAGES ?? "data/images");

// Kept here for the importers that already get it from this module.
export { isSafeUrl };

/**
 * Shops fill missing product photos with a stock placeholder (Shopify's
 * `placeholder.jpg`, WooCommerce's `woocommerce-placeholder.png`, "no image"
 * files). Models and page metadata sometimes hand those back as the coffee's
 * picture; they aren't one.
 */
export function isPlaceholderImage(raw: string): boolean {
  let path: string;
  try { path = decodeURIComponent(new URL(raw).pathname).toLowerCase(); } catch { return false; }
  const file = path.split("/").pop() ?? "";
  return /placeholder|no[-_ ]?image|image[-_ ]?(coming|not[-_ ]?available|unavailable)|default[-_ ]?(product|image)|^missing\./.test(file);
}

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The main product image URL in a product page's HTML. */
export const productImageFromHtml = (html: string, pageUrl: string): string | null => productImagesFromHtml(html, pageUrl)[0] ?? null;

/** Every usable product image URL in a product page's HTML, best first. */
export function productImagesFromHtml(html: string, pageUrl: string): string[] {
  const metas = [...html.matchAll(/<meta\s+[^>]*>/gi)].map((m) => m[0]);
  const attr = (tag: string, name: string) => tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1];
  const candidates: string[] = [];

  for (const key of ["og:image:secure_url", "og:image", "twitter:image", "twitter:image:src"]) {
    for (const tag of metas) {
      if ((attr(tag, "property") ?? attr(tag, "name"))?.toLowerCase() === key) {
        const c = attr(tag, "content");
        if (c) candidates.push(c);
      }
    }
  }

  // JSON-LD Product.image (string, array, or ImageObject)
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1]);
      const nodes = (Array.isArray(data) ? data : [data]).flatMap((n) => (n?.["@graph"] ? n["@graph"] : [n]));
      for (const n of nodes) {
        const type = [].concat(n?.["@type"] ?? []).join(",");
        if (!/Product/i.test(type)) continue;
        const img = n.image;
        const first = Array.isArray(img) ? img[0] : img;
        const url = typeof first === "string" ? first : first?.url;
        if (url) candidates.unshift(url); // a Product's own image beats a generic share image
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  }

  const link = html.match(/<link\s+[^>]*rel=["']image_src["'][^>]*>/i)?.[0];
  if (link) {
    const href = attr(link, "href");
    if (href) candidates.push(href);
  }

  let blocked = false;
  const usable = new Map<string, string>();
  for (const c of candidates) {
    let abs: string;
    try {
      abs = new URL(decode(c), pageUrl).toString();
    } catch {
      continue;
    }
    if (isPlaceholderImage(abs)) continue;
    if (!isSafeUrl(abs)) { blocked = true; continue; }
    // Shopify lists one picture under http and https; keep the first.
    const key = abs.replace(/^https?:/, "");
    if (!usable.has(key)) usable.set(key, abs);
  }
  if (blocked && !usable.size) throw new UnsafeAddressError("no public image candidate");
  return [...usable.values()];
}

async function fetchLimited(url: string, accept: string) {
  const res = await safeFetch(url, { accept, maxBytes: MAX_BYTES, timeoutMs: 12_000 });
  if (res.status < 200 || res.status >= 300) throw new UnexpectedStatusError(res.status);
  return res;
}

/** Look up the product images on a roaster's page, best first. Empty when there aren't any. */
async function findProductImages(productUrl: string): Promise<string[]> {
  const { body, type, url } = await fetchLimited(productUrl, PAGE_ACCEPT);
  if (type && !type.includes("html")) throw new UnexpectedMediaTypeError();
  return productImagesFromHtml(body.toString("utf8"), url);
}

/** A lookup is successful only when Crema can serve the image from its cache. */
export async function fetchProductPhoto(pages: string[], fallback: string | null = null): Promise<ProductPhoto> {
  let failed = false, refused = false;
  const lastStart = Date.now() + LAST_START_MS;
  let candidates: string[] = [];
  for (const page of pages) {
    try {
      candidates = (await findProductImages(page)).slice(0, MAX_CANDIDATES);
      if (candidates.length) break;
    } catch (error) {
      warnFetchFailure("Product image lookup failed", page, error);
      failed = true;
      refused ||= isRefusal(error);
    }
  }
  if (!candidates.length && fallback && !isPlaceholderImage(fallback)) candidates = [fallback];
  for (const [i, imageUrl] of candidates.entries()) {
    if (i && Date.now() > lastStart) break;
    try {
      return { status: "found", imageUrl, path: await saveImage(imageUrl) };
    } catch (error) {
      warnFetchFailure("Image cache failed", imageUrl, error);
      failed = true;
      refused ||= isRefusal(error);
    }
  }
  return { status: refused ? "refused" : failed ? "failed" : pages.length ? "missing" : "unchecked" };
}

/** Download an image into the local cache. Returns the URL path Crema serves it at. */
async function saveImage(url: string): Promise<string> {
  const { body, type } = await fetchLimited(url, IMAGE_ACCEPT);
  const ext = TYPES[type];
  if (!ext) throw new UnexpectedMediaTypeError();
  // A same-URL replacement needs a new path because cached images are immutable.
  const name = `${createHash("sha256").update(body).digest("hex").slice(0, 24)}.${ext}`;
  const dir = imageDir(), temp = path.join(dir, `.${randomUUID()}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(temp, body);
    await rename(temp, path.join(dir, name));
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return `/api/images/${name}`;
}

/** The same download, or null when it fails. */
export async function cacheImage(url: string): Promise<string | null> {
  try {
    return await saveImage(url);
  } catch (error) {
    warnFetchFailure("Image cache failed", url, error);
    return null;
  }
}

export async function readCachedImage(name: string) {
  if (!/^[a-f0-9]{24}\.(jpg|png|webp|gif|avif)$/.test(name)) return null;
  try {
    const data = await readFile(path.join(imageDir(), name));
    const ext = name.split(".").pop()!;
    const type = Object.entries(TYPES).find(([, e]) => e === ext)![0];
    return { data, type };
  } catch {
    return null;
  }
}
