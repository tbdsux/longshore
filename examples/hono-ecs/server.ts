import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createLongshore, Reject, route } from "longshore";
import { postgres } from "longshore/postgres";
import { s3 } from "longshore/s3";
import pg from "pg";
import { z } from "zod";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export const uploads = createLongshore({
  basePath: "/api/upload",
  store: s3({
    bucket: process.env.S3_BUCKET!,
    region: process.env.AWS_REGION!,
    // Only for local S3-compatible servers. On AWS, leave S3_ENDPOINT unset.
    ...(process.env.S3_ENDPOINT && { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true }),
  }),
  state: postgres(db),
  routes: {
    video: route({
      maxSize: "500MB",
      types: ["video/mp4", "video/quicktime"],
      input: z.object({ projectId: z.string() }),

      // Demo only: replace this with your own session or token check.
      authorize: ({ req }) => {
        const user = req.headers.get("authorization")?.replace("Bearer ", "");

        if (!user) throw new Reject(401);

        return { owner: user };
      },

      onStart: ({ uploadId, key, owner, input }) =>
        db.query("insert into files (id, key, user_id, project_id) values ($1, $2, $3, $4)", [uploadId, key, owner, input.projectId]),

      // Runs at least once, so both queries give the same outcome when repeated.
      onStored: async ({ uploadId, file }) => {
        await db.query("update files set status = 'ready', size = $2 where id = $1", [uploadId, file.size]);
        await db.query("insert into jobs (id, name) values ($1, 'process-video') on conflict do nothing", [uploadId]);

        return { fileId: uploadId };
      },

      onFailed: ({ uploadId, reason }) =>
        db.query("update files set status = 'failed', reason = $2 where id = $1", [uploadId, reason]),
    }),
  },
});

export type Uploads = typeof uploads;

const app = new Hono();
app.get("/health", (c) => c.text("ok"));
app.use(
  "/api/upload/*",
  cors({
    origin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
    allowMethods: ["GET", "POST", "PATCH", "HEAD", "DELETE"],
    allowHeaders: ["Authorization", "Content-Type", "Tus-Resumable", "Upload-Length", "Upload-Metadata", "Upload-Offset", "X-Longshore"],
    exposeHeaders: ["Location", "Upload-Offset", "Upload-Length", "Retry-After"],
    maxAge: 7200,
  }),
);
app.all("/api/upload", (c) => uploads.handler(c.req.raw));
app.all("/api/upload/*", (c) => uploads.handler(c.req.raw));

setInterval(() => uploads.cleanup({ olderThan: "24h" }).catch(console.error), 5 * 60_000).unref();

// Longshore reads the rest of a refused chunk. Hono would close the connection after 500 ms and hide the answer.
const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 8080), autoCleanupIncoming: false }, ({ port }) =>
  console.log(`Listening on ${port}`),
);

// Uploads in progress are cut off here. Clients resume them on another task.
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
});
