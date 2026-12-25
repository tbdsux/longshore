// The app that spec/conformance tests. See spec/conformance/README.md.
import { ContainerClient } from "@azure/storage-blob";
import { DatabaseSync } from "node:sqlite";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { createPool } from "mysql2/promise";
import pg from "pg";
import { z } from "zod";
import { azure } from "../src/azure.ts";
import { disk } from "../src/disk.ts";
import { dropbox } from "../src/dropbox.ts";
import { gcs } from "../src/gcs.ts";
import { createLongshore, Reject, route, type Upload } from "../src/index.ts";
import { mongodb } from "../src/mongodb.ts";
import { mysql } from "../src/mysql.ts";
import { postgres } from "../src/postgres.ts";
import { redis } from "../src/redis.ts";
import { s3 } from "../src/s3.ts";
import { sqlite } from "../src/sqlite.ts";

const env = process.env as Record<string, string>;
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
const stores = {
  s3: () => s3({ bucket: env.S3_BUCKET!, region: env.AWS_REGION!, endpoint: env.S3_ENDPOINT!, forcePathStyle: true }),
  gcs: () => gcs({ bucket: env.GCS_BUCKET!, endpoint: env.GCS_ENDPOINT! }),
  azure: () => azure(new ContainerClient(env.AZURE_CONTAINER_URL!)),
  dropbox: () =>
    dropbox({
      appKey: env.DROPBOX_APP_KEY!,
      appSecret: env.DROPBOX_APP_SECRET!,
      refreshToken: env.DROPBOX_REFRESH_TOKEN!,
      endpoint: env.DROPBOX_ENDPOINT!,
    }),
  disk: () => disk({ directory: env.DISK_DIRECTORY! }),
};
const states = {
  postgres: () => postgres(pool),
  redis: () => redis(new Redis(env.STATE_URL!)),
  mysql: () => mysql(createPool(env.STATE_URL!)),
  sqlite: () => sqlite(new DatabaseSync(env.STATE_URL!, { timeout: 5000 })),
  mongodb: () => mongodb(new MongoClient(env.STATE_URL!).db()),
};

async function record(upload: Upload, event: string, detail: string | number): Promise<number> {
  await pool.query("insert into conformance_events (upload_id, event, detail) values ($1, $2, $3)", [upload.uploadId, event, String(detail)]);
  const { rows } = await pool.query("select count(*)::int as n from conformance_events where upload_id = $1 and event = $2", [upload.uploadId, event]);

  return rows[0].n;
}

export const uploads = createLongshore({
  basePath: "/api/upload",
  store: stores[env.STORE as keyof typeof stores](),
  state: states[env.STATE as keyof typeof states](),
  maxConcurrent: 4,
  routes: {
    video: route({
      maxSize: "500MB",
      types: ["video/mp4", "video/quicktime"],
      input: z.object({
        projectId: z.string(),
        failStart: z.boolean().default(false),
        failStored: z.int().default(0),
        failFailed: z.int().default(0),
        slowStored: z.int().default(0),
      }),
      authorize: ({ req }) => {
        const user = req.headers.get("authorization")?.replace("Bearer ", "");

        if (!user) throw new Reject(401);

        if (user === "mallory") throw new Reject(403);

        return { owner: user };
      },
      onStart: async (upload) => {
        await record(upload, "start", upload.owner);

        if (upload.input.failStart) throw new Error("failStart");
      },
      onStored: async (upload) => {
        const calls = await record(upload, "stored", upload.file.size);
        await new Promise((done) => setTimeout(done, upload.input.slowStored));

        if (calls <= upload.input.failStored) throw new Error("failStored");

        return { fileId: upload.uploadId, size: upload.file.size };
      },
      onFailed: async (upload) => {
        if ((await record(upload, "failed", upload.reason)) <= upload.input.failFailed) throw new Error("failFailed");
      },
    }),
    notes: route({
      maxSize: "1MB",
      types: ["text/plain"],
      authorize: "public",
      onStart: (upload) => record(upload, "start", upload.owner),
      onStored: async (upload) => {
        await record(upload, "stored", upload.file.size);

        return { fileId: upload.uploadId, size: upload.file.size };
      },
      onFailed: (upload) => record(upload, "failed", upload.reason),
    }),
  },
});
