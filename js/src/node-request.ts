import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import type { Longshore } from "./server.ts";

/** Express removes the mount path from `url` and keeps the whole one in `originalUrl`. */
type NodeRequest = IncomingMessage & { originalUrl?: string };

/** Answers a Node request with the handler. */
export async function handle(uploads: Pick<Longshore<any>, "handler">, req: NodeRequest): Promise<Response> {
  let request: Request;

  try {
    request = new Request(`http://${req.headers.host || "localhost"}${req.originalUrl ?? req.url}`, {
      method: req.method!,
      // HTTP/2 adds headers such as `:path`, which Request refuses. Middleware may set one to undefined to remove it.
      headers: Object.entries(req.headers).filter(([name, value]) => value !== undefined && !name.startsWith(":")) as [string, string][],
      ...(req.method !== "GET" && req.method !== "HEAD" && { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }),
    });
  } catch {
    return new Response(null, { status: 400 });
  }

  return uploads.handler(request);
}
