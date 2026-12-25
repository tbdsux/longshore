import type { IncomingMessage, ServerResponse } from "node:http";
import { handle } from "./node-request.ts";
import type { Longshore } from "./server.ts";

/** For Express, Connect and `node:http`: `app.use("/api/upload", toNodeHandler(uploads))`. */
export function toNodeHandler(uploads: Pick<Longshore<any>, "handler">): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const response = await handle(uploads, req);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  };
}
