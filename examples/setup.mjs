// Creates the tables and the bucket that every example uses: node examples/setup.mjs
import { readFileSync } from "node:fs";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import pg from "pg";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const db = new pg.Client(process.env.DATABASE_URL ?? "postgres://longshore:longshore@127.0.0.1:55432/longshore");
await db.connect();
const { rows } = await db.query("select to_regclass('longshore_uploads') as found");

if (!rows[0].found) await db.query(read("../spec/schema.sql"));

await db.query(read("app.sql"));
await db.end();

const s3 = new S3Client({
  region: process.env.AWS_REGION ?? "us-east-1",
  endpoint: process.env.S3_ENDPOINT ?? "http://127.0.0.1:57070",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "longshore",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "longshore-secret",
  },
});
await s3.send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET ?? "longshore" })).catch((error) => {
  if (!/BucketAlready/.test(error.name)) throw error;
});
console.log("Ready");
