---
title: TypeScript server
description: Every option of the TypeScript server, and how to mount it in Hono, Express, Fastify, Next.js, SvelteKit and TanStack Start.
---

```bash
npm install longshore @aws-sdk/client-s3 pg
```

It needs Node 22 or later and is ESM only. The [quickstart](/start/quickstart/) shows a complete setup.

## `createLongshore(config)`

| Option | Type | Notes |
| --- | --- | --- |
| `basePath` | `string` | Where the handler is mounted, such as `/api/upload` |
| `store` | `Store` | `s3()`, `gcs()`, `azure()`, `dropbox()` or `disk()`. See [Choose where files go](/guides/storage/) |
| `state` | `State` | `postgres()`, `mysql()`, `sqlite()`, `mongodb()` or `redis()`. See [Store upload progress](/guides/progress/) |
| `routes` | `Record<string, Route>` | Your routes, each made with `route()` |
| `maxConcurrent` | `number` | Requests with file bytes at once in this process. Default 20 |

It returns two functions:

- `handler(req: Request): Promise<Response>` answers every upload request.
- `cleanup({ olderThan }): Promise<{ finished, expired }>` runs [cleanup](/guides/cleanup/). `olderThan` is a string
  such as `"30m"`, `"24h"` or `"7d"`.

## `route(config)`

| Option | Required | Notes |
| --- | --- | --- |
| `maxSize` | Yes | Bytes, or a string such as `"500MB"` |
| `types` | Yes | Allowed MIME types |
| `authorize` | Yes | A function that returns `{ owner }`, or `"public"` |
| `onStored` | Yes | What it returns is the client's result |
| `input` | No | A [Standard Schema](https://standardschema.dev) validator |
| `onStart`, `onFailed` | No | See [Write safe hooks](/guides/hooks/) |

Always wrap a route in `route()`. It is what infers the types of `input` and the result.

## Storage and state

`s3()` takes every `S3Client` option besides `bucket`, such as `credentials`, or `endpoint` and `forcePathStyle` for an
S3-compatible server.

`postgres()` takes a `pg.Pool`, or any object with the same `query(sql, values)` method. `mysql()` takes a pool from
`mysql2/promise`, `sqlite()` a `DatabaseSync` or something like it, `mongodb()` a `Db`, and `redis()` a client from
`ioredis`, for Redis or Valkey.

For Google Cloud Storage, Azure, Dropbox, disk or your own store, see [Choose where files go](/guides/storage/). For another
database, see [Store upload progress](/guides/progress/#use-another-database).

## Mount it

The handler takes a standard `Request`, so it fits any framework that has one. Express and Fastify don't, so they have an
adapter.

### Hono

```ts
import { serve } from "@hono/node-server";

app.all("/api/upload", (c) => uploads.handler(c.req.raw));
app.all("/api/upload/*", (c) => uploads.handler(c.req.raw));

serve({ fetch: app.fetch, autoCleanupIncoming: false });
```

Without `autoCleanupIncoming: false`, Hono closes the connection 500 ms after Longshore refuses a chunk, so a slow browser
sees a network error instead of the reason. Longshore reads the rest of the chunk itself. The option covers your whole
app: a route of yours that starts reading a body has to read all of it, or its connection hangs.

### Express

```ts
import { toNodeHandler } from "longshore/node";

app.use("/api/upload", toNodeHandler(uploads));
```

`express.json()` can come before it. A parser that reads every content type, such as `express.raw({ type: "*/*" })`,
can't, because it takes the file's bytes. `toNodeHandler` also works with Connect and `node:http`.

### Fastify

```ts
import { toFastifyPlugin } from "longshore/fastify";

app.register(toFastifyPlugin(uploads), { prefix: "/api/upload" });
```

It needs Fastify 5 or later. The prefix must equal `basePath`. Fastify's `bodyLimit` doesn't apply to these routes, and
your other routes keep their body parsers.

### Next.js

```ts title="app/api/upload/[[...path]]/route.ts"
const handler = (req: Request) => uploads.handler(req);
export { handler as GET, handler as POST, handler as PATCH, handler as HEAD, handler as DELETE, handler as OPTIONS };
```

:::caution
In Next.js, exclude `/api/upload` from the matcher in `proxy.ts`. The proxy cuts request bodies at 10 MB, and a chunk is
48 MB.
:::

### SvelteKit

```ts title="src/routes/api/upload/[...path]/+server.ts"
import { uploads } from "#lib/server/uploads.ts";
import type { RequestHandler } from "./$types";

export const fallback: RequestHandler = ({ request }) => uploads.handler(request);
```

`adapter-node` needs two environment variables in production:

```bash
BODY_SIZE_LIMIT=50M ORIGIN=https://example.com node build
```

- `BODY_SIZE_LIMIT` is 512 KB by default, and a chunk is 48 MB.
- `ORIGIN` is the address in the browser. When it is wrong, SvelteKit's CSRF check answers uploads with a 403. A page on
  another origin also has to be in `csrf.trustedOrigins`.

### TanStack Start

```ts title="src/routes/api/upload.$.ts"
import { createFileRoute } from "@tanstack/react-router";
import { uploads } from "../../lib/uploads";

export const Route = createFileRoute("/api/upload/$")({
  server: { handlers: { ANY: ({ request }) => uploads.handler(request) } },
});
```

### tRPC and oRPC

Files don't travel through a procedure. Mount Longshore next to your router, under its own path, in whichever framework
above serves it. `authorize` can then call a procedure, so uploads and the rest of your API share one login check:

```ts
// tRPC 11
authorize: async ({ req }) => {
  const caller = appRouter.createCaller(await createContext({ headers: req.headers }));

  return { owner: (await caller.me()).id };
},
```

```ts
// oRPC 2
import { call } from "@orpc/server";

authorize: async ({ req }) => {
  const user = await call(router.me, undefined, { context: { headers: req.headers } });

  return { owner: user.id };
},
```

An `UNAUTHORIZED` error from either one is a 401. Any other error is a 403.

### Use `req.user` or a session

`authorize` gets a standard `Request`, without what Express or Fastify middleware added. Keep the original request in an
`AsyncLocalStorage` to reach it:

```ts
import { AsyncLocalStorage } from "node:async_hooks";

export const requests = new AsyncLocalStorage<{ user?: { id: string } }>();

// In the route
authorize: () => {
  const user = requests.getStore()?.user;

  if (!user) throw new Reject(401);

  return { owner: user.id };
},

// Express, after your login middleware
app.use("/api/upload", (req, _res, next) => requests.run(req, next), toNodeHandler(uploads));

// Fastify, before you register the plugin
app.addHook("preHandler", (req, _reply, done) => requests.run(req, done));
```

### Where it can run

Longshore needs a long-running Node server. Lambda, Vercel Functions and edge runtimes limit request bodies too much.
