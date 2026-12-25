import { createHash } from "node:crypto";
import { createReadStream, existsSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  AbortMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, ListMultipartUploadsCommand, PutObjectCommand, S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { ContainerClient } from "@azure/storage-blob";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { createPool, type RowDataPacket } from "mysql2/promise";
import pg from "pg";
import { expect } from "vitest";

export const MB = 1024 * 1024;
export const servers: { name: string; url: string; pid: number }[] = JSON.parse(process.env.LONGSHORE_SERVERS ?? "[]");

if (!servers.length) throw new Error("Start the suite with run.ts, or set LONGSHORE_SERVERS");

export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

/** Looks at the upload progress directly, without going through a server. */
interface Progress {
  /** The columns of schema.sql, with numbers as strings. */
  row(id: string): Promise<Record<string, any>>;
  count(): Promise<number>;
  /** Changes an upload as if its last change was this many minutes ago. */
  age(id: string, minutes: number): Promise<unknown>;
  /** Gives the lock to a request that doesn't exist, for an hour. */
  stealLock(id: string): Promise<unknown>;
  expireLock(id: string): Promise<unknown>;
  /** Moves an upload to a route that no server has. */
  removeRoute(id: string): Promise<unknown>;
  /** Changes the saved input to one that the route's schema refuses. */
  breakInput(id: string): Promise<unknown>;
  close(): Promise<unknown>;
}

/** Databases that keep JSON as text. */
const parsed = ({ input, result, size, stored_bytes }: Record<string, any>) => ({
  input: JSON.parse(input), result: result ? JSON.parse(result) : null, size: String(size), stored_bytes: String(stored_bytes),
});

function postgresProgress(): Progress {
  const update = (id: string, changes: string) => db.query(`update longshore_uploads set ${changes} where id = $1`, [id]);

  return {
    row: async (id) => (await db.query("select * from longshore_uploads where id = $1", [id])).rows[0],
    count: async () => Number((await db.query("select count(*) from longshore_uploads")).rows[0].count),
    age: (id, minutes) => update(id, `updated_at = now() - interval '${minutes} minutes'`),
    stealLock: (id) => update(id, "lock_token = gen_random_uuid(), lock_expires_at = now() + interval '1 hour'"),
    expireLock: (id) => update(id, "lock_expires_at = now() - interval '1 second'"),
    removeRoute: (id) => update(id, "route = 'removed'"),
    breakInput: (id) => update(id, "input = '{}'"),
    close: async () => {},
  };
}

function mysqlProgress(): Progress {
  const pool = createPool(process.env.STATE_URL!);
  const select = async (sql: string, values: string[] = []) => (await pool.query<RowDataPacket[]>(sql, values))[0][0]!;
  const update = (id: string, changes: string) => pool.query(`update longshore_uploads set ${changes} where id = ?`, [id]);

  return {
    async row(id) {
      const row = await select("select * from longshore_uploads where id = ?", [id]);

      return { ...row, size: String(row.size), stored_bytes: String(row.stored_bytes) };
    },
    count: async () => (await select("select count(*) as count from longshore_uploads")).count,
    age: (id, minutes) => update(id, `updated_at = utc_timestamp(3) - interval ${minutes} minute`),
    stealLock: (id) => update(id, "lock_token = uuid(), lock_expires_at = utc_timestamp(3) + interval 1 hour"),
    expireLock: (id) => update(id, "lock_expires_at = utc_timestamp(3) - interval 1 second"),
    removeRoute: (id) => update(id, "route = 'removed'"),
    breakInput: (id) => update(id, "input = '{}'"),
    close: () => pool.end(),
  };
}

function sqliteProgress(): Progress {
  const sqlite = new DatabaseSync(process.env.STATE_URL!, { timeout: 5000 });
  const update = async (id: string, changes: string) => sqlite.prepare(`update longshore_uploads set ${changes} where id = ?`).run(id);

  return {
    async row(id) {
      const row = sqlite.prepare("select * from longshore_uploads where id = ?").get(id) as any;

      return { ...row, ...parsed(row), parts: JSON.parse(row.parts) };
    },
    count: async () => sqlite.prepare("select count(*) as count from longshore_uploads").get()!.count as number,
    age: (id, minutes) => update(id, `updated_at = datetime('now', '-${minutes} minutes')`),
    stealLock: (id) => update(id, `lock_token = '${crypto.randomUUID()}', lock_expires_at = datetime('now', '+1 hour')`),
    expireLock: (id) => update(id, "lock_expires_at = datetime('now', '-1 second')"),
    removeRoute: (id) => update(id, "route = 'removed'"),
    breakInput: (id) => update(id, "input = '{}'"),
    close: async () => sqlite.close(),
  };
}

function mongodbProgress(): Progress {
  const client = new MongoClient(process.env.STATE_URL!);
  const uploads = client.db().collection<{ _id: string; [column: string]: any }>("longshore_uploads");
  const update = (_id: string, changes: object) => uploads.updateOne({ _id }, { $set: changes });

  return {
    async row(id) {
      const row = (await uploads.findOne({ _id: id }))!;

      return { ...row, ...parsed(row), parts: JSON.parse(row.parts) };
    },
    count: () => uploads.countDocuments(),
    age: (id, minutes) => update(id, { updated_at: new Date(Date.now() - minutes * 60_000) }),
    stealLock: (id) => update(id, { lock_token: crypto.randomUUID(), lock_expires_at: new Date(Date.now() + 3_600_000) }),
    expireLock: (id) => update(id, { lock_expires_at: new Date(Date.now() - 1000) }),
    removeRoute: (id) => update(id, { route: "removed" }),
    breakInput: (id) => update(id, { input: "{}" }),
    close: () => client.close(),
  };
}

function redisProgress(): Progress {
  const client = new Redis(process.env.STATE_URL!);
  const keyOf = (id: string) => `{longshore}:upload:${id}`;

  return {
    async row(id) {
      const hash = await client.hgetall(keyOf(id));
      const parts = Object.keys(hash).filter((field) => field.startsWith("part:")).map((field) => JSON.parse(hash[field]!));
      parts.sort((a, b) => a.number - b.number);

      return { lock_token: null, ...hash, ...parsed(hash), parts };
    },
    count: async () => (await client.keys(keyOf("*"))).length,
    age: (id, minutes) => client.hset(keyOf(id), "updated_at", Date.now() - minutes * 60_000),
    stealLock: (id) => client.hset(keyOf(id), "lock_token", crypto.randomUUID(), "lock_expires_at", Date.now() + 3_600_000),
    expireLock: (id) => client.hset(keyOf(id), "lock_expires_at", Date.now() - 1000),
    removeRoute: (id) => client.hset(keyOf(id), "route", "removed"),
    breakInput: (id) => client.hset(keyOf(id), "input", "{}"),
    close: () => client.quit(),
  };
}

export const STATE = process.env.STATE ?? "postgres";
const databases: Record<string, () => Progress> = {
  postgres: postgresProgress, mysql: mysqlProgress, sqlite: sqliteProgress, mongodb: mongodbProgress, redis: redisProgress,
};
export const progress = databases[STATE]!();
export const { row } = progress;
export const close = () => Promise.all([db.end(), progress.close()]);

/** Looks at the store directly, without going through a server. */
interface Files {
  /** Undefined if there is no finished object. Disk keeps no content type. */
  read(key: string): Promise<{ type?: string; body: AsyncIterable<Uint8Array> } | undefined>;
  /** Whether the parts of an unfinished upload are there. */
  unfinished(key: string, multipartId: string): Promise<boolean>;
  /** Makes the parts disappear, like a lifecycle rule. */
  drop(key: string, multipartId: string): Promise<void>;
  /** Replaces a finished object. */
  replace(key: string, body: Buffer): Promise<unknown>;
}

const s3Client = () => new S3Client({ region: process.env.AWS_REGION!, endpoint: process.env.S3_ENDPOINT!, forcePathStyle: true });

function s3Files(): Files {
  const Bucket = process.env.S3_BUCKET!;
  const s3 = s3Client();

  return {
    async read(Key) {
      const found = await s3.send(new HeadObjectCommand({ Bucket, Key })).catch(() => undefined);

      if (!found) return undefined;

      const { Body } = await s3.send(new GetObjectCommand({ Bucket, Key }));

      return { type: found.ContentType, body: Body as AsyncIterable<Uint8Array> };
    },
    async unfinished(Prefix, multipartId) {
      const { Uploads = [] } = await s3.send(new ListMultipartUploadsCommand({ Bucket, Prefix }));

      return Uploads.some((upload) => upload.UploadId === multipartId);
    },
    async drop(Key, UploadId) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }));
    },
    replace: (Key, Body) => s3.send(new PutObjectCommand({ Bucket, Key, Body })),
  };
}

function azureFiles(): Files {
  const container = new ContainerClient(process.env.AZURE_CONTAINER_URL!);

  return {
    async read(key) {
      const blob = container.getBlobClient(key);

      if (!(await blob.exists())) return undefined;

      const { contentType, readableStreamBody } = await blob.download();

      return { type: contentType, body: readableStreamBody as unknown as AsyncIterable<Uint8Array> };
    },
    async unfinished(key) {
      const blocks = await container.getBlockBlobClient(key).getBlockList("uncommitted").catch(() => undefined);

      return !!blocks?.uncommittedBlocks?.length;
    },
    async drop(key) {
      await container.getBlockBlobClient(key).commitBlockList([]);
      await container.deleteBlob(key);
    },
    replace: (key, body) => container.getBlockBlobClient(key).upload(body, body.length),
  };
}

function diskFiles(): Files {
  const path = (name: string) => `${process.env.DISK_DIRECTORY}/${name}`;

  return {
    read: async (key) => (existsSync(path(key)) ? { body: createReadStream(path(key)) } : undefined),
    unfinished: async (_key, multipartId) => existsSync(path(multipartId)),
    drop: async (_key, multipartId) => rmSync(path(multipartId)),
    replace: async (key, body) => writeFileSync(path(key), body),
  };
}

export const STORE = process.env.STORE ?? "s3";
/** Whether the parts of a failed upload stay until they expire, because the store can't drop them. */
export const KEEPS_PARTS = STORE === "dropbox";
// gcs.ts keeps its bytes in S3, and dropbox.ts in a directory.
const files = STORE === "azure" ? azureFiles() : STORE === "disk" || STORE === "dropbox" ? diskFiles() : s3Files();

/** Every call moves to the next server, so state shared only in memory fails the suite. */
let turn = 0;
export const nextUrl = () => servers[turn++ % servers.length]!.url;

/** Bytes that look like an MP4 file but differ in every part. */
export function mp4(size: number): Buffer {
  const file = Buffer.alloc(size);

  for (let i = 0; i < size; i += 4096) file.writeUInt32LE(i / 4096 + 1, i);

  file.write("\0\0\0\x20ftypisom", 0, "latin1");

  return file;
}

/** A body that is sent without Content-Length. */
export const stream = (data: Uint8Array) => new Response(data as BodyInit).body!;

export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

export const metadata = (values: Record<string, string>) =>
  Object.entries(values).map(([key, value]) => `${key} ${Buffer.from(value).toString("base64")}`).join(",");

export interface Options {
  method?: string;
  user?: string | null;
  headers?: Record<string, string>;
  body?: Uint8Array | ReadableStream;
  url?: string;
}

export async function send(path: string, { method = "GET", user = "alice", headers = {}, body, url = nextUrl() }: Options = {}) {
  const res = await fetch(`${url}/api/upload${path}`, {
    method,
    headers: {
      "Tus-Resumable": "1.0.0",
      "X-Longshore": "1",
      ...(user && { Authorization: `Bearer ${user}` }),
      ...headers,
    },
    body,
    duplex: "half",
  } as RequestInit);
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;

  return { status: res.status, headers: res.headers, code: json?.error?.code as string | undefined, json, offset: Number(res.headers.get("upload-offset") ?? NaN) };
}

export interface CreateOptions extends Options {
  size?: number;
  input?: Record<string, unknown>;
  meta?: Record<string, string>;
  body?: Uint8Array;
}

/** Sends a create request for the `video` route, with the first chunk if there is a body. */
export function create({ size, input = {}, meta = {}, headers = {}, body, ...options }: CreateOptions = {}) {
  return send("", {
    method: "POST",
    headers: {
      "Upload-Length": String(size ?? body?.length ?? 100),
      "Upload-Metadata": metadata({ route: "video", filetype: "video/mp4", input: JSON.stringify({ projectId: "p1", ...input }), ...meta }),
      ...(body && { "Content-Type": "application/offset+octet-stream" }),
      ...headers,
    },
    body,
    ...options,
  });
}

export const idOf = (res: { headers: Headers }) => res.headers.get("location")!.split("/").pop()!;

/** Creates an upload and returns its ID. */
export async function start(options: CreateOptions = {}): Promise<string> {
  const res = await create(options);
  expect(res.status, JSON.stringify(res.json)).toBe(201);

  return idOf(res);
}

export const patch = (id: string, offset: number, body: Uint8Array | ReadableStream, options: Options = {}) =>
  send(`/${id}`, {
    method: "PATCH",
    body,
    ...options,
    headers: { "Content-Type": "application/offset+octet-stream", "Upload-Offset": String(offset), ...options.headers },
  });
export const head = (id: string, options: Options = {}) => send(`/${id}`, { method: "HEAD", ...options });
export const cancel = (id: string, options: Options = {}) => send(`/${id}`, { method: "DELETE", ...options });
export const finish = (id: string, options: Options = {}) => send(`/${id}/finish`, { method: "POST", ...options });

export async function cleanup(minutes: number): Promise<{ finished: number; expired: number }> {
  const res = await fetch(`${nextUrl()}/cleanup?olderThan=${minutes}`, { method: "POST" });
  expect(res.status).toBe(200);

  return (await res.json()) as { finished: number; expired: number };
}

/** A PATCH whose body stays open, to act on a request that is still running. */
export function openPatch(id: string, offset: number, length: number, url = nextUrl()) {
  const req = http.request(`${url}/api/upload/${id}`, {
    method: "PATCH",
    headers: {
      "Tus-Resumable": "1.0.0",
      Authorization: "Bearer alice",
      "Content-Type": "application/offset+octet-stream",
      "Upload-Offset": offset,
      "Content-Length": length,
    },
  });
  const status = new Promise<number>((done) => {
    req.on("response", (res) => done(res.resume().statusCode!));
    req.on("error", () => done(0));
  });

  return {
    status,
    write: (data: Uint8Array) => new Promise<void>((done) => void req.write(data, () => done())),
    destroy: () => req.destroy(),
  };
}

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function until<T>(check: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const value = await check();

    if (ok(value) || Date.now() > end) return value;
  }
}

export async function events(id: string): Promise<string[]> {
  const { rows } = await db.query("select event || ':' || detail as e from conformance_events where upload_id = $1 order by id", [id]);

  return rows.map((row) => row.e);
}

/** SHA-256 of the finished object, or undefined if there is none. */
export async function object(id: string): Promise<string | undefined> {
  const found = await files.read((await row(id)).object_key);

  if (!found) return undefined;

  const hash = createHash("sha256");

  for await (const chunk of found.body) hash.update(chunk);

  return hash.digest("hex");
}

export async function objectType(id: string): Promise<string | undefined> {
  return (await files.read((await row(id)).object_key))?.type;
}

export async function multipartExists(id: string): Promise<boolean> {
  const { object_key, multipart_id } = await row(id);

  return files.unfinished(object_key, multipart_id);
}

export async function dropParts(id: string): Promise<void> {
  const { object_key, multipart_id } = await row(id);
  await files.drop(object_key, multipart_id);
}

export async function replaceObject(id: string, body: Buffer): Promise<void> {
  await files.replace((await row(id)).object_key, body);
}

/** Sends a part to S3 again, like a request whose copy arrives late. */
export async function replacePart(id: string, PartNumber: number, Body: Buffer): Promise<void> {
  const { object_key: Key, multipart_id: UploadId } = await row(id);
  await s3Client().send(new UploadPartCommand({ Bucket: process.env.S3_BUCKET!, Key, UploadId, PartNumber, Body }));
}
