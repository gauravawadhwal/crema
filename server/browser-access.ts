import { isIP } from "node:net";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

const LOCAL_SUFFIXES = [".local", ".home", ".home.arpa", ".lan", ".ts.net"];

const requestHost = (c: Context) => (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
const bareName = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");

export function knownName(host: string) {
  let name: string;
  try { name = bareName(new URL("http://" + host).hostname); } catch { return false; }
  return name.startsWith("[") || isIP(name) > 0 || !name.includes(".") || LOCAL_SUFFIXES.some(s => name.endsWith(s)) ||
    (process.env.CREMA_HOSTS ?? "").split(",").map(bareName).includes(name);
}

/** Refuses unfamiliar Host names, so another website can't point its own name at this server (DNS rebinding). */
export const knownHost = createMiddleware(async (c, next) => {
  if (!knownName(requestHost(c))) return c.json({ error: "this server name isn't allowed (see CREMA_HOSTS)" }, 403);
  await next();
});

export function crossSite(c: Context) {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  // Serve terminates HTTPS but preserves the external Host, including :8443.
  const host = requestHost(c);
  return (site !== undefined && site !== "same-origin" && site !== "none") ||
    (origin !== undefined && origin !== "https://" + host && origin !== "http://" + host);
}

export function privateOrigin(raw?: string) {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && url.origin === raw && !url.hostname.includes("*")) return url;
  } catch { /* Missing or invalid origin keeps the split port voice-only. */ }
}
