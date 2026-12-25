import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { call, ORPCError, os } from "@orpc/server";
import { initTRPC, TRPCError } from "@trpc/server";
import express from "express";
import Fastify from "fastify";
import { afterEach, expect, test, vi } from "vitest";
import { toFastifyPlugin } from "../src/fastify.ts";
import { createLongshore, type Route, route } from "../src/index.ts";
import { toNodeHandler } from "../src/node.ts";
import { handle } from "../src/node-request.ts";
import { memoryState, memoryStore } from "../src/testing.ts";
import { createServer, MB, video } from "./setup.ts";

type Uploads = ReturnType<ReturnType<typeof createServer>["uploads"]>;
const closers: (() => unknown)[] = [];
afterEach(() => Promise.all(closers.splice(0).map((close) => close())));

/** Each app has a JSON route of its own and sets a header the way CORS middleware does. */
const start = {
  async express(uploads: Uploads) {
    const app = express();
    app.use(express.json(), (_req, res, next) => {
      res.setHeader("Access-Control-Expose-Headers", "Location");
      next();
    });
    app.post("/echo", (req, res) => void res.json(req.body));
    app.use("/api/upload", toNodeHandler(uploads));
    const server = app.listen(0, "127.0.0.1");
    closers.push(() => server.close());
    await new Promise((done) => server.once("listening", done));

    return (server.address() as AddressInfo).port;
  },
  async fastify(uploads: Uploads) {
    const app = Fastify();
    app.addHook("onRequest", async (_req, reply) => void reply.header("Access-Control-Expose-Headers", "Location"));
    app.post("/echo", async (req) => req.body);
    app.register(toFastifyPlugin(uploads), { prefix: "/api/upload" });
    closers.push(() => app.close());
    await app.listen({ port: 0, host: "127.0.0.1" });

    return (app.server.address() as AddressInfo).port;
  },
};

const createHeaders = (size: number) => ({
  "Tus-Resumable": "1.0.0", "X-Longshore": "1", Authorization: "alice", "Upload-Length": String(size), "Content-Type": "application/offset+octet-stream",
  "Upload-Metadata": `route ${btoa("video")},filetype ${btoa("video/mp4")},input ${btoa('{"projectId":"p"}')}`,
});

test.each(["express", "fastify"] as const)("%s serves an upload next to the app's own routes", async (name) => {
  const server = createServer();
  const port = await start[name](server.uploads());
  const origin = `http://127.0.0.1:${port}`;
  const headers = createHeaders(1000);

  const created = await fetch(`${origin}/api/upload`, { method: "POST", headers, body: video(1000) });
  expect([created.status, created.headers.get("upload-offset")]).toEqual([201, "1000"]);
  expect(created.headers.get("access-control-expose-headers")).toBe("Location");
  const url = origin + created.headers.get("location");
  expect((await fetch(url, { method: "HEAD", headers })).headers.get("upload-length")).toBe("1000");
  const finished = await fetch(`${url}/finish`, { method: "POST", headers: { "X-Longshore": "1", Authorization: "alice" } });
  expect(await finished.json()).toMatchObject({ data: { size: 1000 } });
  expect([...server.store.objects.values()].map((object) => object.length)).toEqual([1000]);

  // The first 8 MB are refused while the rest is on its way, which must not break the connection.
  const refused = await fetch(`${origin}/api/upload`, { method: "POST", headers: createHeaders(32 * MB), body: new Uint8Array(32 * MB) });
  expect(await refused.json()).toMatchObject({ error: { code: "type_not_allowed" } });

  const echo = await fetch(`${origin}/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"a":1}' });
  expect(await echo.json()).toEqual({ a: 1 });
  const badHost = await new Promise((done) =>
    request({ port, host: "127.0.0.1", path: "/api/upload", headers: { Host: "a b" } }, (res) => done(res.resume().statusCode)).end(),
  );
  expect(badHost).toBe(400);
});

test("a header that middleware removed stays away, and an empty host is fine", async () => {
  const seen: Request[] = [];
  const uploads = { handler: async (req: Request) => (seen.push(req), new Response()) };
  const headers = { host: "", authorization: undefined, "x-a": "b", ":path": "/" };
  expect((await handle(uploads, { method: "GET", url: "/api/upload", headers } as never)).status).toBe(200);
  expect([...seen[0]!.headers.keys()]).not.toContain("authorization");
  expect(seen[0]!.headers.get("x-a")).toBe("b");
});

const t = initTRPC.context<{ user: string | null }>().create();
const trpc = t.router({
  me: t.procedure.query(({ ctx }) => {
    if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });

    if (ctx.user === "mallory") throw new TRPCError({ code: "FORBIDDEN" });

    return { id: ctx.user };
  }),
});
const orpc = {
  me: os.$context<{ user: string | null }>().handler(({ context }) => {
    if (!context.user) throw new ORPCError("UNAUTHORIZED");

    if (context.user === "mallory") throw new ORPCError("FORBIDDEN");

    return { id: context.user };
  }),
};

test.each<[string, (user: string | null) => Promise<{ id: string }>]>([
  ["tRPC", (user) => trpc.createCaller({ user }).me()],
  ["oRPC", (user) => call(orpc.me, undefined, { context: { user } })],
])("authorize can call a %s procedure and keeps its 401 and 403", async (_name, me) => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const authorize: Route["authorize"] = async ({ req }) => ({ owner: (await me(req.headers.get("authorization"))).id });
  const uploads = createLongshore({
    basePath: "/",
    store: memoryStore(),
    state: memoryState(),
    routes: { video: route({ maxSize: "1MB", types: ["video/mp4"], authorize, onStored: () => {} }) },
  });
  const status = async (user?: string) => {
    const { Authorization: _, "Content-Type": __, ...headers } = createHeaders(5);

    return (await uploads.handler(new Request("http://test/", { method: "POST", headers: { ...headers, ...(user && { Authorization: user }) } }))).status;
  };

  expect([await status(), await status("mallory"), await status("alice")]).toEqual([401, 403, 201]);
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});
