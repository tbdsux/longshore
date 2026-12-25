// Every place for upload progress must follow the same rules. All but SQLite need the databases in compose.yaml:
// docker compose --profile state up -d --wait && npm run test:state -w longshore
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { createPool } from "mysql2/promise";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createLongshore, route, type State } from "../src/index.ts";
import { mongodb } from "../src/mongodb.ts";
import { mysql } from "../src/mysql.ts";
import { postgres } from "../src/postgres.ts";
import { redis } from "../src/redis.ts";
import { sqlite } from "../src/sqlite.ts";
import { memoryStore } from "../src/testing.ts";

const schema = (file: string) => readFileSync(new URL(`../../spec/${file}`, import.meta.url), "utf8");
const MB = 1024 * 1024;
const START = "00000000-0000-0000-0000-000000000000";

interface Backend {
  state: State;
  /** Moves an upload's last change, or the end of its lock, into the past. */
  age(id: string, seconds: number): Promise<unknown>;
  expireLock(id: string): Promise<unknown>;
  close(): Promise<unknown>;
}

const redisKey = (id: string) => `{longshore}:upload:${id}`;

async function redisBackend(port: number): Promise<Backend> {
  const client = new Redis({ host: "127.0.0.1", port, db: 15 });
  await client.flushdb();

  return {
    state: redis(client),
    age: (id, seconds) => client.hset(redisKey(id), "updated_at", Date.now() - seconds * 1000),
    expireLock: (id) => client.hset(redisKey(id), "lock_expires_at", Date.now() - 1000),
    close: () => client.quit(),
  };
}

const backends: Record<string, () => Promise<Backend>> = {
  redis: () => redisBackend(56379),
  valkey: () => redisBackend(56380),
  async mysql() {
    const admin = createPool("mysql://root:longshore@127.0.0.1:53306/longshore");
    await admin.query("drop database if exists state_test");
    await admin.query("create database state_test");
    await admin.end();
    const pool = createPool("mysql://root:longshore@127.0.0.1:53306/state_test");
    await pool.query(schema("schema.mysql.sql"));

    return {
      state: mysql(pool),
      age: (id, seconds) => pool.query("update longshore_uploads set updated_at = utc_timestamp(3) - interval ? second where id = ?", [seconds, id]),
      expireLock: (id) => pool.query("update longshore_uploads set lock_expires_at = utc_timestamp(3) - interval 1 second where id = ?", [id]),
      close: () => pool.end(),
    };
  },
  async postgres() {
    const url = "postgres://longshore:longshore@127.0.0.1:55432/";
    const admin = new pg.Pool({ connectionString: `${url}longshore` });
    await admin.query("drop database if exists state_test with (force)");
    await admin.query("create database state_test");
    await admin.end();
    const pool = new pg.Pool({ connectionString: `${url}state_test` });
    await pool.query(schema("schema.sql"));

    return {
      state: postgres(pool),
      age: (id, seconds) => pool.query("update longshore_uploads set updated_at = now() - $2 * interval '1 second' where id = $1", [id, seconds]),
      expireLock: (id) => pool.query("update longshore_uploads set lock_expires_at = now() - interval '1 second' where id = $1", [id]),
      close: () => pool.end(),
    };
  },
  async mongodb() {
    const client = await MongoClient.connect("mongodb://127.0.0.1:57017");
    const db = client.db("state_test");
    await db.dropDatabase();
    const uploads = db.collection<{ _id: string }>("longshore_uploads");

    return {
      state: mongodb(db),
      age: (id, seconds) => uploads.updateOne({ _id: id }, { $set: { updated_at: new Date(Date.now() - seconds * 1000) } }),
      expireLock: (id) => uploads.updateOne({ _id: id }, { $set: { lock_expires_at: new Date(Date.now() - 1000) } }),
      close: () => client.close(),
    };
  },
  async sqlite() {
    const db = new DatabaseSync(":memory:");
    db.exec(schema("schema.sqlite.sql"));

    return {
      state: sqlite(db),
      age: async (id, seconds) => db.prepare("update longshore_uploads set updated_at = datetime('now', ?) where id = ?").run(`-${seconds} seconds`, id),
      expireLock: async (id) => db.prepare("update longshore_uploads set lock_expires_at = datetime('now', '-1 second') where id = ?").run(id),
      close: async () => db.close(),
    };
  },
};

describe.each(process.env.STATE_TESTS ? Object.keys(backends) : ["sqlite"])("%s", (name) => {
  let backend: Backend;
  let state: State;
  beforeAll(async () => {
    backend = await backends[name]!();
    state = backend.state;
  });
  afterAll(() => backend.close());

  const token = () => crypto.randomUUID();
  async function add(size = 20 * MB, changes: { fileName?: string | null } = {}) {
    const upload = {
      id: crypto.randomUUID(), route: "video", key: "uploads/video/x", owner: "Zoë", input: { projectId: "p", tags: ["ü", null] },
      fileName: "naïve 🎬.mp4", contentType: "video/mp4", size, multipartId: "m".repeat(300), ...changes,
    };
    await state.insert(upload);

    return upload;
  }

  test("returns what was saved", async () => {
    const upload = await add();
    expect(await state.get(upload.id)).toEqual({ ...upload, storedBytes: 0, parts: [], status: "uploading", result: null, failureReason: null });
    expect(await state.get(token())).toBeUndefined();
    await state.delete(upload.id);
    expect(await state.get(upload.id)).toBeUndefined();
  });

  test.each([null, ""])("keeps a file name of %j", async (fileName) => {
    const { id } = await add(MB, { fileName });
    expect((await state.get(id))?.fileName).toBe(fileName);
  });

  test("gives the lock to one of many", async () => {
    const { id } = await add();
    const tries = await Promise.all(Array.from({ length: 20 }, () => state.lock(id, token())));
    expect(tries.filter(Boolean)).toHaveLength(1);
    expect(await state.lock(token(), token())).toBeUndefined();
  });

  test("lets a request take over an expired or released lock", async () => {
    const { id } = await add();
    const [a, b, c] = [token(), token(), token()];
    expect(await state.lock(id, a)).toMatchObject({ id });
    expect(await state.renew(id, a)).toBe(false);
    await state.requestRelease(id);
    expect(await state.renew(id, a)).toBe(true);

    await state.unlock(id, b); // Not the holder, so this does nothing.
    expect(await state.lock(id, b)).toBeUndefined();
    await state.unlock(id, a);
    expect(await state.lock(id, b)).toMatchObject({ id });
    expect(await state.renew(id, b)).toBe(false); // The old request for release is gone.

    await backend.expireLock(id);
    expect(await state.lock(id, c)).toMatchObject({ id });
    expect(await state.renew(id, b)).toBeUndefined();
    expect(await state.savePart(id, b, 8 * MB, { number: 1, etag: "x" })).toBe(false);
    expect(await state.markStored(id, b, null)).toBe(false);
    expect(await state.markFailed(id, b, "expired")).toBe(false);
    expect(await state.get(id)).toMatchObject({ storedBytes: 0, parts: [], status: "uploading" });
  });

  test("keeps parts in order, with their ETags unchanged", async () => {
    const { id } = await add(100 * MB);
    const lock = token();
    await state.lock(id, lock);
    const parts = Array.from({ length: 12 }, (_, i) => ({ number: i + 1, etag: `"etag'${i}\\"` }));

    for (const part of parts) expect(await state.savePart(id, lock, part.number * 8 * MB, part)).toBe(true);

    expect(await state.get(id)).toMatchObject({ storedBytes: 96 * MB, parts });
  });

  test.each([[{ fileId: "f", n: 1.5, list: [] }], [null], ["text"]])("saves the result %j and frees the lock", async (result) => {
    const { id } = await add();
    const lock = token();
    await state.lock(id, lock);
    expect(await state.markStored(id, lock, result)).toBe(true);
    expect(await state.get(id)).toMatchObject({ status: "stored", result });
    expect(await state.renew(id, lock)).toBeUndefined();
    expect(await state.lock(id, token())).toBeUndefined();
  });

  test("finds stale uploads in ID order, once each", async () => {
    for (let row; (row = await state.lockStale(token(), START, 0)); ) await state.delete(row.id); // Clear earlier tests.

    const all = (await Promise.all(Array.from({ length: 130 }, () => add()))).map((u) => u.id).sort();
    const [complete, locked, failed, fresh] = all as [string, string, string, string];
    const lock = token();

    for (const id of [complete, failed]) await state.lock(id, lock);

    await state.savePart(complete, lock, 20 * MB, { number: 1, etag: "x" });
    await state.unlock(complete, lock);
    await state.markFailed(failed, lock, "cancelled");
    await Promise.all(all.map((id) => backend.age(id, id === fresh ? 10 : id === complete ? 90 : 7200)));
    await state.lock(locked, token());

    const found: string[] = [];

    for (let after = START, row; (row = await state.lockStale(token(), after, 3600)); after = row.id) found.push(row.id);

    expect(found).toEqual(all.filter((id) => ![locked, failed, fresh].includes(id)));
    expect((await state.get(failed))?.failureReason).toBe("cancelled");
  });

  test("expires an upload only if it is old enough", async () => {
    const { id } = await add();
    const [lock, other] = [token(), token()];
    await state.lock(id, lock);
    await backend.age(id, 90);
    expect(await state.markExpired(id, lock, 3600)).toBe(false);
    expect(await state.markExpired(id, other, 60)).toBe(false);
    expect(await state.renew(id, lock)).toBe(false); // Still locked.
    expect(await state.markExpired(id, lock, 60)).toBe(true);
    expect(await state.get(id)).toMatchObject({ status: "failed", failureReason: "expired" });
    expect(await state.renew(id, lock)).toBeUndefined();
  });

  test("shares stale uploads between cleanups that run at the same time", async () => {
    for (let row; (row = await state.lockStale(token(), START, 0)); ) await state.delete(row.id);

    const all = (await Promise.all(Array.from({ length: 60 }, () => add()))).map((u) => u.id).sort();
    await Promise.all(all.map((id) => backend.age(id, 7200)));
    const found = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const mine: string[] = [];

        let after = START;

        for (let row; (row = await state.lockStale(token(), after, 3600)); after = row.id) mine.push(row.id);

        // It may not stop early because another one was faster, so there is nothing left now.
        expect(await state.lockStale(token(), after, 3600)).toBeUndefined();

        return mine;
      }),
    );
    expect(found.flat().sort()).toEqual(all);
  });

  test("input that a database can't store is not a server error", async () => {
    const routes = { note: route({ maxSize: "1MB", types: ["text/plain"], authorize: "public", onStored: () => {} }) };
    const uploads = createLongshore({ basePath: "/", store: memoryStore(), state, routes });
    // Half of a surrogate pair. Only databases that check JSON refuse it.
    const metadata = `route ${btoa("note")},filetype ${btoa("text/plain")},input ${btoa('{"a":"\\ud800"}')}`;
    const headers = { "Tus-Resumable": "1.0.0", "Upload-Length": "1", "Upload-Metadata": metadata };
    const res = await uploads.handler(new Request("http://test/", { method: "POST", headers }));
    expect(res.status).toBe(name === "postgres" || name === "mysql" ? 400 : 201);
  });

  test("carries a whole upload across two servers", async () => {
    let failures = 1;
    const store = memoryStore();
    const server = () =>
      createLongshore({
        basePath: "/u",
        store,
        state,
        routes: {
          note: route({
            maxSize: "50MB",
            types: ["text/plain"],
            authorize: "public",
            onStored: ({ file }) => {
              if (failures-- > 0) throw new Error("onStored failed once");

              return { size: file.size };
            },
          }),
        },
      });
    const servers = [server(), server()];
    let turn = 0;
    const send = (method: string, path: string, headers: Record<string, string> = {}, body?: Uint8Array<ArrayBuffer>) =>
      servers[turn++ % 2]!.handler(new Request(`http://test/u${path}`, { method, body, headers: { "Tus-Resumable": "1.0.0", "X-Longshore": "1", ...headers } }));
    const file = new Uint8Array(20 * MB).fill(65);
    const chunk = { "Content-Type": "application/offset+octet-stream" };

    const created = await send("POST", "", { "Upload-Length": String(file.length), "Upload-Metadata": `route ${btoa("note")},filetype ${btoa("text/plain")}` });
    const path = `/${created.headers.get("location")!.split("/").pop()}`;
    expect((await send("PATCH", path, { ...chunk, "Upload-Offset": "0" }, file.slice(0, 8 * MB))).status).toBe(204);
    expect((await send("HEAD", path)).headers.get("upload-offset")).toBe(String(8 * MB));
    expect((await send("PATCH", path, { ...chunk, "Upload-Offset": String(8 * MB) }, file.slice(8 * MB))).status).toBe(204);
    expect((await send("POST", `${path}/finish`)).status).toBe(500);

    for (let i = 0; i < 2; i++) expect(await (await send("POST", `${path}/finish`)).json()).toMatchObject({ data: { size: file.length } });

    expect([...store.objects.values()].map((o) => o.length)).toEqual([file.length]);
  });
});

test.skipIf(!process.env.STATE_TESTS)("mysql keeps a lock while the clock stands still, also without CLIENT_FOUND_ROWS", async () => {
  const admin = createPool("mysql://root:longshore@127.0.0.1:53306/longshore");
  await admin.query("drop database if exists state_test_clock");
  await admin.query("create database state_test_clock");
  const pool = createPool({ uri: "mysql://root:longshore@127.0.0.1:53306/state_test_clock", flags: ["-FOUND_ROWS"], connectionLimit: 1 });
  await pool.query(schema("schema.mysql.sql"));
  await pool.query("set timestamp = 1798200000");
  const state = mysql(pool);
  const [id, lock] = [crypto.randomUUID(), crypto.randomUUID()];
  await state.insert({ id, route: "a", key: "k", owner: "o", input: {}, fileName: null, contentType: "a/b", size: MB, multipartId: "m" });
  await state.lock(id, lock);

  for (let i = 0; i < 3; i++) expect(await state.renew(id, lock)).toBe(false);

  await pool.end();
  await admin.query("drop database state_test_clock");
  await admin.end();
});

describe.skipIf(!process.env.STATE_TESTS).each([["redis", 56379], ["valkey", 56380]])("only in %s", (_name, port) => {
  const client = new Redis({ host: "127.0.0.1", port: Number(port), db: 14, lazyConnect: true });
  const state = redis(client);
  const id = crypto.randomUUID();
  const upload = { id, route: "a", key: "k", owner: "o", input: {}, fileName: null, contentType: "a/b", size: 20 * MB, multipartId: "m" };
  beforeAll(() => client.flushdb());
  afterAll(() => client.quit());

  test("a command that is sent twice counts once", async () => {
    const lock = crypto.randomUUID();

    for (let i = 0; i < 2; i++) await state.insert(upload);

    for (let i = 0; i < 2; i++) expect(await state.lock(id, lock)).toMatchObject({ id });

    for (let i = 0; i < 2; i++) expect(await state.savePart(id, lock, 8 * MB, { number: 1, etag: "x" })).toBe(true);

    expect((await state.get(id))?.parts).toEqual([{ number: 1, etag: "x" }]);
    await state.unlock(id, lock);
  });

  test("only ended uploads disappear by themselves", async () => {
    expect([await client.ttl(redisKey(id)), await client.zcard("{longshore}:unfinished")]).toEqual([-1, 1]);
    const lock = crypto.randomUUID();
    await state.lock(id, lock);
    await state.markStored(id, lock, null);
    expect(await client.ttl(redisKey(id))).toBeGreaterThan(86_000);
    expect(await client.zcard("{longshore}:unfinished")).toBe(0);
  });
});
