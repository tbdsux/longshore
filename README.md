# ![Longshore](docs/src/assets/banner.svg)

Typed, resumable uploads through your own server, for TypeScript, Python, Go and Rust.

- **Resumes** after a dropped connection, a page refresh or a server deploy.
- **Done means done.** The client gets a result only after your `onStored` code has run, and retries until it does.
- **Your server stays in charge.** Files never go straight from the browser to your storage, so there are no presigned
  URLs and no storage events.
- **Your storage.** S3 and compatible services such as Cloudflare R2, Google Cloud Storage, Azure Blob Storage, Dropbox
  or plain disk, all built into every server.
- **Typed end to end.** Route names, inputs and results are checked in your React, Vue, Svelte or Solid code, whichever
  language the server is in.

```tsx
const useUpload = createUploadHook<Uploads>({ endpoint: "/api/upload" });
const { upload, progress, pause, resume, cancel } = useUpload("video");
const { fileId } = await upload(file, { projectId });
```

## Pick your server

| Server | Install | Guide |
| --- | --- | --- |
| TypeScript | `npm install longshore` | [js](js/README.md) |
| Python | `pip install longshore-py` | [python](python/README.md) |
| Go | `go get github.com/tbdsux/longshore/go` | [go](go/README.md) |
| Rust | `cargo add longshore-rs` | [rust](rust/README.md) |

The browser client and its React, Vue, Svelte and Solid hooks are always `npm install longshore`. On PyPI and crates.io,
plain `longshore` is a different project.

## Pick your storage

| Store | TypeScript | Python | Go | Rust |
| --- | --- | --- | --- | --- |
| S3, R2, Supabase, B2, Spaces, Wasabi, Tigris, Hetzner, MinIO | `longshore/s3` | `longshore_py.s3` | `s3store` | `S3Store` |
| Google Cloud Storage, Firebase | `longshore/gcs` | `longshore_py.gcs` | `gcsstore` | `GcsStore` |
| Azure Blob Storage | `longshore/azure` | `longshore_py.azure` | `azurestore` | `AzureStore` |
| Dropbox | `longshore/dropbox` | `longshore_py.dropbox` | `dropboxstore` | `DropboxStore` |
| Disk | `longshore/disk` | `longshore_py.disk` | `diskstore` | `DiskStore` |

[Choose where files go](https://longshore.tbdh.dev/guides/storage/) shows how to set up each one, or your own.

## Pick where progress goes

| State | TypeScript | Python | Go | Rust |
| --- | --- | --- | --- | --- |
| Postgres | `longshore/postgres` | `longshore_py.postgres` | `pgstate` | `PostgresState` |
| MySQL 8 | `longshore/mysql` | `longshore_py.mysql` | `mysqlstate` | `MysqlState` |
| SQLite, on one machine | `longshore/sqlite` | `longshore_py.sqlite` | `sqlitestate` | `SqliteState` |
| MongoDB | `longshore/mongodb` | `longshore_py.mongodb` | `mongodbstate` | `MongodbState` |
| Redis and Valkey | `longshore/redis` | `longshore_py.redis` | `redisstate` | `RedisState` |

[Store upload progress](https://longshore.tbdh.dev/guides/progress/) helps you choose. Servers in different languages can
share any of them.

## How it works

1. **Create.** The browser sends the file's details. Your `authorize` and `onStart` run.
2. **Chunks.** The file follows in 48 MB requests. The server cuts them into 8 MB parts and sends those to your storage.
   After a failure, the browser asks how many bytes were stored and continues from there.
3. **Finish.** The server completes the file, checks its size and runs your `onStored`. The browser retries this
   step until it gets the result.

Uploads use the [tus 1.0](https://tus.io/protocols/resumable-upload) protocol, and state and locks live in your
database, so any server can handle any request. Only the disk store writes bytes to disk, and each active request holds
about 8 MB.

- [Documentation](https://longshore.tbdh.dev): quickstart, guides and reference
- [Deploy guide](https://longshore.tbdh.dev/guides/deploy/): storage permissions, lifecycle rule, CORS, timeouts and ECS
- [Reverse proxies](https://longshore.tbdh.dev/guides/reverse-proxies/): nginx, Traefik, Caddy, Apache and Cloudflare
- [Protocol](spec/protocol.md): every request, error code and retry rule
- [Examples](examples/README.md): Hono, FastAPI, Go and Axum servers, and Next.js, Vue, Svelte and Solid apps
- [Changelog](CHANGELOG.md): what changed in each version
- [Security policy](SECURITY.md): how to report a vulnerability

## Development

`spec/` is the source of truth. To change behavior, update `spec/` first, then the conformance suite, then each server.

```bash
npm install && npm run build
docker compose up -d --wait
npm test                                   # TypeScript unit and type tests
npm run conformance -- js                  # also express, fastify, go, python or rust
npm run conformance -- js go python rust   # one upload served by all four
STORE=disk npm run conformance -- js       # also gcs, azure or dropbox, see spec/conformance/README.md
STATE=sqlite npm run conformance -- js     # also mysql, mongodb, redis or valkey
npm run sync                               # after editing anything in spec/
npm run docs                               # the documentation site, on http://localhost:4321
```

All packages share one version number. Go releases use `go/v0.1.0` style tags.

## License

MIT
