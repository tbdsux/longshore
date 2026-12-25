// Serves the conformance app with the framework named on the command line.
import { serve } from "@hono/node-server";
import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import { toFastifyPlugin } from "../src/fastify.ts";
import { toNodeHandler } from "../src/node.ts";
import { uploads } from "./uploads.ts";

const port = Number(process.env.PORT);
const cleanup = (olderThan: unknown) => uploads.cleanup({ olderThan: `${Number(olderThan)}m` });

const servers = {
  hono() {
    const app = new Hono();
    app.get("/health", (c) => c.text("ok"));
    app.post("/cleanup", async (c) => c.json(await cleanup(c.req.query("olderThan"))));
    app.all("/api/upload", (c) => uploads.handler(c.req.raw));
    app.all("/api/upload/*", (c) => uploads.handler(c.req.raw));
    // Longshore reads the rest of a refused chunk. Hono would close the connection after 500 ms and hide the answer.
    serve({ fetch: app.fetch, port, autoCleanupIncoming: false });
  },
  express() {
    const app = express();
    app.use(express.json());
    app.get("/health", (_req, res) => void res.send("ok"));
    app.post("/cleanup", async (req, res) => void res.json(await cleanup(req.query.olderThan)));
    app.use("/api/upload", toNodeHandler(uploads));
    app.listen(port);
  },
  async fastify() {
    const app = Fastify();
    app.get("/health", () => "ok");
    app.post("/cleanup", (req) => cleanup((req.query as { olderThan: string }).olderThan));
    app.register(toFastifyPlugin(uploads), { prefix: "/api/upload" });
    await app.listen({ port });
  },
};
await servers[process.argv[2] as keyof typeof servers]();
