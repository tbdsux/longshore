# longshore

```bash
npm install longshore
```

Typed, resumable uploads through your own server. This package has the TypeScript server, the browser client, hooks for
React, Vue, Svelte and Solid, and the type generator. There are also servers for
[Python](https://github.com/tbdsux/longshore/tree/main/python), [Go](https://github.com/tbdsux/longshore/tree/main/go)
and [Rust](https://github.com/tbdsux/longshore/tree/main/rust).

The server needs Node 22 or later, a database and somewhere to put files. With Postgres and S3, that is:

```bash
npm install @aws-sdk/client-s3 pg
```

## 1. Create the table

Copy `node_modules/longshore/schema.sql` into your migrations. For MySQL and SQLite, use
`schema.mysql.sql` or `schema.sqlite.sql` from the same folder. MongoDB, Redis and Valkey need none.

## 2. Define routes

```ts
// lib/uploads.ts
import { createLongshore, Reject, route } from "longshore";
import { postgres } from "longshore/postgres";
import { s3 } from "longshore/s3";
import { z } from "zod";

export const uploads = createLongshore({
  basePath: "/api/upload",
  store: s3({ bucket: process.env.BUCKET!, region: process.env.AWS_REGION! }),
  state: postgres(pool), // a pg.Pool
  routes: {
    video: route({
      maxSize: "500MB",
      types: ["video/mp4", "video/quicktime"],
      input: z.object({ projectId: z.string() }),

      // Runs on every request for the upload. Throw to reject.
      authorize: async ({ req, input }) => {
        const user = await getUser(req);

        if (!user) throw new Reject(401);

        await assertCanEdit(user.id, input.projectId);

        return { owner: user.id };
      },

      // Runs once, before any bytes are stored.
      onStart: async ({ uploadId, key, owner }) => {
        await db.insert(files).values({ id: uploadId, key, userId: owner, status: "pending" });
      },

      // Runs at least once, after the stored file is verified.
      onStored: async ({ uploadId, file }) => {
        await db.update(files).set({ status: "ready", size: file.size }).where(eq(files.id, uploadId));
        await queue.add("process-video", { fileId: uploadId }, { jobId: uploadId });

        return { fileId: uploadId }; // typed on the client
      },

      onFailed: async ({ uploadId, reason }) => {
        await db.update(files).set({ status: "failed", reason }).where(eq(files.id, uploadId));
      },
    }),
  },
});

export type Uploads = typeof uploads;
```

- `input` takes any [Standard Schema](https://standardschema.dev) validator, such as Zod, Valibot or ArkType.
- `authorize` must return the same owner for every request of an upload. `new Reject(401)`, or any error with a `status`
  of 401 or a `code` of `UNAUTHORIZED`, becomes `unauthorized`; everything else becomes `forbidden`. Use `authorize: "public"` to let anyone upload.
- The declared type and the type detected from the file's first bytes must both be in `types`. Formats without a
  signature, such as CSV, are only checked by their declared type.
- `s3()` also takes every `S3Client` option, such as `endpoint` and `credentials`.
- `store` can also be `gcs()` from `longshore/gcs`, `azure()` from `longshore/azure`, `dropbox()` from
  `longshore/dropbox` or `disk()` from `longshore/disk`. See
  [Choose where files go](https://longshore.tbdh.dev/guides/storage/).
- `state` can also be `mysql()` from `longshore/mysql`, `sqlite()` from `longshore/sqlite`, `mongodb()` from
  `longshore/mongodb` or `redis()` from `longshore/redis`, which works with Valkey too. See
  [Store upload progress](https://longshore.tbdh.dev/guides/progress/), also for using another database.
- `maxConcurrent` limits how many chunks one process handles at once. The default is 20.

## 3. Mount the handler

It takes a standard `Request` and returns a `Response`.

```ts
// Hono
app.all("/api/upload", (c) => uploads.handler(c.req.raw));
app.all("/api/upload/*", (c) => uploads.handler(c.req.raw));
serve({ fetch: app.fetch, autoCleanupIncoming: false }); // from @hono/node-server

// Express: import { toNodeHandler } from "longshore/node"
app.use("/api/upload", toNodeHandler(uploads));

// Fastify: import { toFastifyPlugin } from "longshore/fastify"
app.register(toFastifyPlugin(uploads), { prefix: "/api/upload" });

// Next.js: app/api/upload/[[...path]]/route.ts
const handler = (req: Request) => uploads.handler(req);
export { handler as GET, handler as POST, handler as PATCH, handler as HEAD, handler as DELETE, handler as OPTIONS };

// SvelteKit: src/routes/api/upload/[...path]/+server.ts
export const fallback: RequestHandler = ({ request }) => uploads.handler(request);

// TanStack Start: src/routes/api/upload.$.ts
export const Route = createFileRoute("/api/upload/$")({
  server: { handlers: { ANY: ({ request }) => uploads.handler(request) } },
});
```

SvelteKit needs two settings in production, and tRPC and oRPC procedures work inside `authorize`. See
[Mount it](https://longshore.tbdh.dev/servers/typescript/#mount-it).

## 4. Upload from the browser

```tsx
import { createUploadHook } from "longshore/react";
import type { Uploads } from "@/lib/uploads";

const useUpload = createUploadHook<Uploads>({ endpoint: "/api/upload" });

function VideoPicker({ projectId }: { projectId: string }) {
  const { upload, progress, status, error, pause, resume, cancel } = useUpload("video");

  async function onPick(file: File) {
    const { fileId } = await upload(file, { projectId });
  }
}
```

The hooks for other frameworks take and return the same. Only the state is read differently:

| Import | `progress`, `status` and `error` |
| --- | --- |
| `longshore/react` | Values: `progress` |
| `longshore/vue` | Refs: `progress` in templates, `progress.value` in scripts |
| `longshore/svelte` | Stores: `$progress` |
| `longshore/solid` | Accessors: `progress()` |

- `status` is `idle`, `uploading`, `paused`, `finishing`, `done` or `error`. `progress` goes from 0 to 1.
- `upload` rejects with an `UploadError` whose `code` says why, such as `too_large`, `network` or `cancelled`.
- After a page refresh the user picks the file again, and the upload continues where it stopped.
- Options: `headers` (an object or function, for bearer tokens), `withCredentials` (cookies for another origin) and
  `chunkSize` (a multiple of 8 MB, 48 MB by default).

Without a framework, `createUploadClient<Uploads>(options).upload("video", file, input, onChange)` from
`longshore/client` returns `{ result, state, pause, resume, cancel }`.

## Python, Go or Rust server

Export the server's schema as its guide describes, then generate the same `Uploads` type:

```bash
npx longshore generate longshore.json --out src/uploads.gen.ts
```

## Writing hooks

- `onStored` and `onFailed` can run more than once, so make them safe to repeat. Above, the update and the job ID give
  the same outcome each time.
- If `onStored` throws, the file is kept and the client tries again. Queue slow work instead of doing it there.
- A job ID only prevents duplicates while the queue remembers it, so workers should check whether the file was already
  processed.
- `onStart`, `onStored` and `onFailed` get no request, because cleanup can trigger the last two.

## Cleanup

Run this on a schedule, for example every five minutes. It finishes uploads whose bytes all arrived and expires the ones
nobody touched for the time you give:

```ts
await uploads.cleanup({ olderThan: "24h" });
```

If your hooks keep failing for an upload, cleanup tries again for a week. The file stays in your storage after that.

## Testing your app

`longshore/testing` keeps everything in memory:

```ts
import { memoryState, memoryStore } from "longshore/testing";

const store = memoryStore();
const uploads = createLongshore({ basePath: "/api/upload", store, state: memoryState(), routes });
// store.objects holds the finished files by key.
```

## Before production

Read the [deploy guide](https://longshore.tbdh.dev/guides/deploy/) for storage permissions, the lifecycle rule, CORS and timeouts.
In Next.js, exclude `/api/upload` from the proxy matcher, because the proxy cuts bodies at 10 MB.
