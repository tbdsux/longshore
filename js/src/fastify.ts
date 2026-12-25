import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { handle } from "./node-request.ts";
import type { Longshore } from "./server.ts";

/** `app.register(toFastifyPlugin(uploads), { prefix: "/api/upload" })` */
export function toFastifyPlugin(uploads: Pick<Longshore<any>, "handler">): FastifyPluginAsync {
  return async (app) => {
    // Longshore reads the body itself. This only affects routes inside the plugin.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser("*", (_req, _body, done) => done(null));
    // Fastify sends the Response, which keeps headers that other plugins set, such as CORS.
    const handler = (req: FastifyRequest) => handle(uploads, req.raw);
    app.all("/", handler);
    app.all("/*", handler);
  };
}
