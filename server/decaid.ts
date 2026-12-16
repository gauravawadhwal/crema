import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

// Node fetch adds Sec-Fetch-Mode even to server requests. Use plain HTTP(S)
// so Decaid sees only the browser metadata supplied by the proxy caller.
// Never follow redirects with a request intended for the configured tablet.
export async function requestDecaid(url: URL, options: {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal: AbortSignal;
}) {
  const { method = "GET", headers, body, signal } = options;
  const client = url.protocol === "https:" ? https : http;
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = client.request(url, { method, headers, signal }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  const status = res.statusCode!;
  const empty = method === "HEAD" || [204, 205, 304].includes(status);
  if (empty) res.resume();
  return new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, {
    status, headers: { "content-type": res.headers["content-type"] ?? "application/json" },
  });
}
