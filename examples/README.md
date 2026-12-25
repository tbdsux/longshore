# Examples

Four servers with the same `video` route, and four browser apps with the same page that work with any of them.

| Example | Server | Run it from the example's folder |
| --- | --- | --- |
| `hono-ecs` | TypeScript, Hono | `node --env-file=../local.env server.ts` |
| `fastapi` | Python, FastAPI | `uv run --env-file ../local.env uvicorn app:app --port 8080` |
| `go-http` | Go, `net/http` | `env $(cat ../local.env) go run .` |
| `axum` | Rust, Axum | `env $(cat ../local.env) cargo run` |

| Example | Browser app | Run it from the example's folder |
| --- | --- | --- |
| `next-app` | React, with its own Next.js server | `npm run dev` |
| `vue-app` | Vue | `npm run dev` |
| `svelte-app` | Svelte | `npm run dev` |
| `solid-app` | Solid | `npm run dev` |

Start Postgres and an S3-compatible server first, from the repo root:

```bash
npm install && npm run build
docker compose up -d --wait
node examples/setup.mjs
```

Every browser app runs on `http://localhost:3000`, so start one at a time. The Vue, Svelte and Solid apps have no server
and upload to `http://localhost:8080/api/upload`, so start one of the servers as well. For another address, set
`VITE_UPLOAD_ENDPOINT`.

`next-app` uploads to its own route handler. To use another server, set its address. The generated types are in
`next-app/lib/uploads.gen.ts`:

```bash
NEXT_PUBLIC_UPLOAD_ENDPOINT=http://localhost:8080/api/upload npm run dev
```

The browser tests in `next-app/e2e` run against all four apps. From the repo root:

```bash
npm run e2e -w longshore-example-next
npm run e2e -w longshore-example-next -- --project vue
```

Every server example:

- listens on `PORT`, 8080 by default, and answers `GET /health`
- treats the bearer token as the user name, which is only good enough for a demo
- allows cross-origin requests from `WEB_ORIGIN`, `http://localhost:3000` by default
- writes to the tables in `app.sql`, and uses the `jobs` table in place of a queue
- runs cleanup every five minutes
- has a `Dockerfile` that builds from the repo root: `docker build -f examples/go-http/Dockerfile .`

All of them keep upload progress in Postgres. To use another database, see
[Store upload progress](https://longshore.tbdh.dev/guides/progress/).

`ecs.yaml` runs any of these images on ECS as two tasks behind a load balancer. See [the deploy guide](https://longshore.tbdh.dev/guides/deploy/).
