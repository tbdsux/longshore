// Starts conformance apps and runs the suite against them: node run.ts js [express] [fastify] [go] [python] [rust] [-- vitest args]
// STORE picks where files go: s3 (the default), gcs, azure, dropbox or disk.
// STATE picks where upload progress goes: postgres (the default), mysql, sqlite, mongodb, redis or valkey.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { BlobServiceClient, ContainerSASPermissions } from "@azure/storage-blob";
import { Redis } from "ioredis";
import { MongoClient } from "mongodb";
import { createConnection } from "mysql2/promise";
import pg from "pg";
import { startDropbox } from "./dropbox.ts";
import { startGcs } from "./gcs.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const apps: Record<string, { build?: string[]; dir: string; run: (port: string) => string[] }> = {
  js: { dir: "js", run: () => ["node", "conformance/server.ts", "hono"] },
  express: { dir: "js", run: () => ["node", "conformance/server.ts", "express"] },
  fastify: { dir: "js", run: () => ["node", "conformance/server.ts", "fastify"] },
  go: { dir: "go", build: ["go", "build", "-o", "../.conformance/go", "./conformance"], run: () => ["../.conformance/go"] },
  python: {
    dir: "python",
    build: ["uv", "sync", "--quiet"],
    run: (port) => [".venv/bin/python", "-m", "uvicorn", "conformance.app:app", "--port", port, "--log-level", "warning"],
  },
  rust: {
    dir: "rust",
    build: ["cargo", "build", "--release", "--quiet", "--all-features", "--example", "conformance"],
    run: () => ["target/release/examples/conformance"],
  },
};

const files = ["protocol", "large"];
const args = process.argv.slice(2);
const split = args.indexOf("--") === -1 ? args.length : args.indexOf("--");
const names = args.slice(0, split);

if (!names.length || names.some((name) => !apps[name])) {
  console.error(`usage: run.ts <${Object.keys(apps).join("|")}>... [-- vitest args]`);
  process.exit(2);
}

const admin = process.env.DATABASE_URL ?? "postgres://longshore:longshore@127.0.0.1:55432/longshore";
const STATE = process.env.STATE ?? "postgres";
const temporary = mkdtempSync(`${tmpdir()}/longshore-conformance-`);
const sharedEnv = {
  ...process.env,
  STORE: process.env.STORE ?? "s3",
  S3_ENDPOINT: process.env.S3_ENDPOINT ?? "http://127.0.0.1:57070",
  S3_BUCKET: "conformance",
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? "longshore",
  AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? "longshore-secret",
};

const s3 = new S3Client({
  region: sharedEnv.AWS_REGION,
  endpoint: sharedEnv.S3_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: sharedEnv.AWS_ACCESS_KEY_ID, secretAccessKey: sharedEnv.AWS_SECRET_ACCESS_KEY },
});
await s3.send(new CreateBucketCommand({ Bucket: sharedEnv.S3_BUCKET })).catch((error: Error) => {
  if (!/BucketAlready/.test(error.name)) throw error;
});

/** Gets the store ready and returns the variables that its servers and tests need. */
const stores: Record<string, () => Promise<Record<string, string>>> = {
  s3: async () => ({}),
  async gcs() {
    const { url, credentials } = await startGcs(s3, temporary);
    // Without a project, Google's Node library asks the real Google Cloud for one.
    const google = { GOOGLE_APPLICATION_CREDENTIALS: credentials, GOOGLE_CLOUD_PROJECT: "conformance" };

    return { GCS_ENDPOINT: url, GCS_BUCKET: sharedEnv.S3_BUCKET, ...google };
  },
  async azure() {
    // The account that every Azurite has.
    const key = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
    const connection = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${key};BlobEndpoint=http://127.0.0.1:57100/devstoreaccount1;`;
    const container = BlobServiceClient.fromConnectionString(connection).getContainerClient("conformance");
    await container.createIfNotExists();
    const expiresOn = new Date(Date.now() + 86_400_000);

    return { AZURE_CONTAINER_URL: await container.generateSasUrl({ permissions: ContainerSASPermissions.parse("racwd"), expiresOn }) };
  },
  // The tests look into the directory themselves.
  dropbox: async () => ({ DISK_DIRECTORY: `${temporary}/files`, ...(await startDropbox(`${temporary}/files`)) }),
  disk: async () => ({ DISK_DIRECTORY: `${temporary}/files` }),
};
const prepare = stores[sharedEnv.STORE];

if (!prepare) throw new Error(`STORE must be one of ${Object.keys(stores).join(", ")}`);

Object.assign(sharedEnv, await prepare());

for (const name of new Set(names)) {
  const { build, dir } = apps[name]!;

  if (build) execFileSync(build[0]!, build.slice(1), { cwd: root + dir, stdio: "inherit" });
}

const freePort = () =>
  new Promise<string>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(String(port)));
    });
  });

async function startServer(name: string, env: NodeJS.ProcessEnv) {
  const port = await freePort();
  const [command, ...rest] = apps[name]!.run(port);
  const child = spawn(command!, rest, { cwd: root + apps[name]!.dir, env: { ...env, PORT: port }, stdio: ["ignore", "inherit", "inherit"] });
  const url = `http://127.0.0.1:${port}`;

  for (let i = 0; !(await fetch(`${url}/health`).then((r) => r.ok, () => false)); i++) {
    if (i > 100 || child.exitCode !== null) throw new Error(`${name} did not start`);

    await new Promise((done) => setTimeout(done, 100));
  }

  return { name, url, child };
}

interface State {
  /** What servers call it. */
  name: string;
  url: string;
  drop(): Promise<unknown>;
}

const withDatabase = (server: string, database: string | number) => Object.assign(new URL(server), { pathname: `/${database}` }).href;
const schema = (file: string) => readFileSync(`${root}spec/${file}`, "utf8");

/** Redis has 16 numbered databases, so two runs at the same time would empty each other's. */
async function redisState(server: string, file: string): Promise<State> {
  const url = withDatabase(process.env.STATE_URL ?? server, files.indexOf(file) + 1);
  const client = new Redis(url);
  await client.flushdb();

  return { name: "redis", url, drop: () => client.flushdb().then(() => client.quit()) };
}

/** Creates an empty place for the upload progress of one test file. */
const states: Record<string, (file: string, database: string, postgres: pg.Client, url: string) => Promise<State>> = {
  async postgres(_file, _database, postgres, url) {
    await postgres.query(schema("schema.sql"));

    return { name: "postgres", url, drop: async () => {} };
  },
  redis: (file) => redisState("redis://127.0.0.1:56379", file),
  valkey: (file) => redisState("redis://127.0.0.1:56380", file),
  async mysql(_file, database) {
    const server = process.env.STATE_URL ?? "mysql://root:longshore@127.0.0.1:53306";
    const admin = await createConnection(server);
    await admin.query(`create database ${database}`);
    await admin.query(`use ${database}`);
    await admin.query(schema("schema.mysql.sql"));

    return { name: "mysql", url: withDatabase(server, database), drop: () => admin.query(`drop database ${database}`).then(() => admin.end()) };
  },
  async sqlite(file) {
    const url = `${temporary}/${file}.db`;
    const db = new DatabaseSync(url);
    db.exec("pragma journal_mode = wal");
    db.exec(schema("schema.sqlite.sql"));
    db.close();

    return { name: "sqlite", url, drop: async () => {} };
  },
  async mongodb(_file, database) {
    const url = withDatabase(process.env.STATE_URL ?? "mongodb://127.0.0.1:57017", database);
    const client = new MongoClient(url);
    await client.db().collection("longshore_uploads").createIndex({ status: 1, _id: 1 });

    return { name: "mongodb", url, drop: () => client.db().dropDatabase().then(() => client.close()) };
  },
};
const createState = states[STATE];

if (!createState) throw new Error(`STATE must be one of ${Object.keys(states).join(", ")}`);

/** Runs one test file against its own databases and servers, so the files don't disturb each other. */
async function runFile(file: string, pool: pg.Pool): Promise<number> {
  const database = `conformance_${process.pid}_${file}`;
  const url = withDatabase(admin, database);
  await pool.query(`create database ${database}`);
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  const state = await createState!(file, database, db, url);
  const env = { ...sharedEnv, DATABASE_URL: url, STATE: state.name, STATE_URL: state.url };
  await db.query("create table conformance_events (id bigserial primary key, upload_id uuid not null, event text not null, detail text not null)");
  await db.end();

  // One language still gets two servers, because requests must be able to move between them.
  const servers = await Promise.all((names.length === 1 ? [...names, ...names] : names).map((name) => startServer(name, env)));
  const list = servers.map(({ name, url, child }) => ({ name, url, pid: child.pid }));
  const vitest = spawn("npx", ["vitest", "run", file, ...args.slice(split + 1)], {
    cwd: `${root}spec/conformance`,
    stdio: "inherit",
    env: { ...env, LONGSHORE_SERVERS: JSON.stringify(list) },
  });
  const status = await new Promise<number>((done) => vitest.on("exit", (code) => done(code ?? 1)));

  for (const { child } of servers) child.kill();

  await state.drop();
  await pool.query(`drop database ${database} with (force)`);

  return status;
}

const pool = new pg.Pool({ connectionString: admin });
const statuses = await Promise.all(files.map((file) => runFile(file, pool)));
await pool.end();
rmSync(temporary, { recursive: true });
process.exit(Math.max(...statuses));
