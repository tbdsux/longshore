# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

Longshore is typed, resumable file uploads through an app's own server. It is one protocol, tus 1.0 plus a finish
request, with four server implementations: TypeScript (`js/`), Go (`go/`), Python (`python/`) and Rust (`rust/`). The
browser client and the React, Vue, Svelte and Solid hooks are also in `js/`. The four servers must behave the same, because
requests for one upload may reach servers in different languages.

## Changing behavior

`spec/` is the source of truth. Work in this order:

1. `spec/protocol.md`, the queries and schemas, `mongodb.json`, `redis.lua` or `signatures.json`, then `npm run sync`.
2. The conformance suite in `spec/conformance/`. If its routes or hooks change, change all four apps under test:
   `js/conformance/`, `go/conformance/`, `python/conformance/` and `rust/examples/conformance.rs`.
3. All four servers. A bug in one is often in the others too, so check each of them.
4. The docs: the package's `README.md`, `docs/src/content/docs/` (`servers/<language>.md` and the guides) and `examples/`.

### Generated files

Never edit these by hand. CI fails if a copy of `spec/` is out of date.

| File | Made by |
| --- | --- |
| `js/src/spec.gen.ts`, `docs/src/content/docs/reference/protocol.md`, `rust/schema*.sql`, `LICENSE` in `python/` and `rust/`, everything in `python/longshore_py/spec/`, `rust/src/spec/` and `go/internal/spec/` except `spec.go` | `npm run sync` |
| `js/schema*.sql`, `js/LICENSE` (not in git) | `prepack` |
| `examples/next-app/lib/uploads.gen.ts`, and `src/uploads.gen.ts` in the Vue, Svelte and Solid examples | `longshore generate` |
| The marked blocks in `examples/next-app/AGENTS.md` | `next dev`. Read that file before you change the Next.js app |

### The queries

`queries.sql` is for Postgres, `queries.mysql.sql` for MySQL, `queries.sqlite.sql` for SQLite, `mongodb.json` for MongoDB, and
`redis.lua` for Redis and Valkey. They have the same steps, with the same names, parameters and results, so change them all
together.

- Each language splits the SQL files at `-- name:` and the next `;`, so a query can't contain a `;`, not even in a comment.
- Most servers read uploads by column position. Steps that return an upload must return the same columns in the same
  order.
- Parameters are numbered up to `$9`. For MySQL and SQLite the servers replace them with `?`, and in `mongodb.json` a string
  that is only `"$1"` stands for the value.
- MySQL has no `returning`. The servers run `<name>_row` after a query that changed a row.
- Every SQLite query needs a `returning`, because `better-sqlite3` refuses to read from one without.
- In a MongoDB update that is a list, text from users needs `$literal`, or a value such as `$owner` would read a field.
- Drivers for Redis repeat a command whose answer was lost, so a step must be safe to run twice.
- A new column also needs all three schemas, `columns` in `redis.lua` and `mongodb.json`, the row type of each server and
  `memoryState` in `js/src/testing.ts`.

## Commands

From the repo root:

```bash
npm install && npm run build
npm run sync                                                       # after editing anything in spec/
npm test                                                           # TypeScript unit and type tests
npm test -w longshore -- test/server.test.ts -t "maxConcurrent"    # one of them
npm run check -w longshore && npx tsc --noEmit -p spec/conformance # type check
npm run lint                                                       # npm run lint -- --fix adds missing blank lines
npm run docs                                                       # docs site on http://localhost:4321
npm run check -w longshore-docs && npm run build -w longshore-docs # the build fails on broken links
```

From each package's folder:

```bash
# go/, where gofmt must print nothing. golangci-lint run --fix adds missing blank lines
gofmt -l . && go vet ./... && golangci-lint run ./... && go test -race ./...
go test -run TestMountedAtTheRoot .

# python/
uv sync
uv run ruff check . && uv run ruff format --check . && uv run flake8 . ../examples/fastapi
uv run mypy && uv run pytest
uv run pytest -k bad_routes

# rust/
cargo fmt --check && cargo clippy --all-targets --all-features -- -D warnings && cargo test --all-features
cargo test --all-features --lib refuses_bad_routes
for feature in "" s3 gcs azure dropbox mysql sqlite mongodb redis; do cargo clippy --no-default-features --features "$feature" -- -D warnings; done
```

### Conformance suite

Unit tests cover little of the protocol. After any server change, run the conformance suite, which tests real servers
with a real Postgres and store:

```bash
docker compose up -d --wait
npm run conformance -- go                        # or js, express, fastify, python, rust
npm run conformance -- js go python rust         # each request goes to the next server
npm run conformance -- js -- -t "OPTIONS"        # one test, arguments after the second -- go to Vitest
STORE=disk npm run conformance -- js             # or s3 (default), gcs, azure, dropbox
docker compose --profile azure up -d --wait      # needed for STORE=azure
STATE=sqlite npm run conformance -- js           # or postgres (default), mysql, mongodb, redis, valkey
docker compose --profile state up -d --wait      # needed for the last four
```

- The runner builds the servers and creates a database for each test file, so nothing needs to be migrated.
- Python may print a traceback about a database that doesn't exist when the run ends. Go by the exit code.
- One run opens up to about 40 Postgres connections and the Compose Postgres allows 100. To run several at once, set
  `DATABASE_URL` to a Postgres with a higher `max_connections`. Runs with `STATE=redis` or `valkey` empty the databases they
  use, so each also needs its own server in `STATE_URL`.

Other suites that need Compose:

```bash
docker compose --profile state up -d --wait && npm run test:state -w longshore # every state, without a server
node examples/setup.mjs && npm run e2e -w longshore-example-next               # Playwright in three browsers
```

The Playwright suite also tests the Vue, Svelte and Solid examples in Chromium. All four show the same page, so change them
together.

## Architecture

### Life of an upload

1. `POST /` checks the route, size, type and input, calls `authorize`, starts a multipart upload in the store, inserts a
   row and calls `onStart`.
2. `PATCH /:id` cuts the body into 8 MB parts. Each part goes to the store, and then one query saves its offset. The file
   type is detected from the first part.
3. `POST /:id/finish` completes the object, checks its size, calls `onStored` and saves the result. The client only gets a
   result after that, and repeats the request until it does.
4. `cleanup` finishes uploads whose bytes all arrived and expires the rest. The app runs it on a schedule.

The code for this is in one file per language: `js/src/server.ts`, `go/handler.go`, `python/longshore_py/server.py` and
`rust/src/server.rs`. They use the same function names (`create`, `patch`, `load`, `receive`, `storeChunk`, `failUpload`,
`finishUpload`, in each language's case), which makes it easy to compare them.

### Rules every server keeps

- **No state in memory.** All state and locks are in the database. The only exception is the count of
  running uploads behind `503 busy`.
- **Locks have tokens.** Every write under a lock names its `lock_token`. If no row changes, the lock was lost and the
  request must stop with `locked`. A chunk gives up its lock when another request asks for it. Finish, cancel and cleanup
  never do.
- **A lost connection doesn't cancel work.** What comes after `authorize` runs to its end: `context.WithoutCancel` in Go,
  `asyncio.shield` in Python, `tokio::spawn` in Rust.
- **`onStored` and `onFailed` run at least once.** If one fails, nothing is saved, so that a retry or cleanup calls it again.
- **Early answers still read the body**, for up to 60 seconds or 64 MB. Otherwise a browser that is still sending never sees
  the answer.
- **Errors don't leak.** The client gets a code and a general message. Store and database errors, bucket names and object
  keys only go to the log.

### Stores and state

A store has six methods: create, put part, complete, size, abort and delete. Complete must succeed if the multipart upload
is already gone, and abort and delete if there is nothing to remove. What a store writes is part of the protocol (see
"Storage" in `spec/protocol.md`), because servers in different languages can share one.

State is Postgres, MySQL, SQLite, MongoDB, Redis or Valkey, in every language. Each server has one place that turns the
steps into its own types (`js/src/state.ts`, `go/handler.go`, `python/longshore_py/state.py` and `rust/src/state.rs`), and
a small file for each database that only runs a step by name. Apps can write their own state only in TypeScript, by design.
`sqlite()` in TypeScript takes anything with the small `SqliteDatabase` interface, so don't use more of `DatabaseSync` there.

Postgres code must work behind a transaction-mode pooler such as PgBouncer, so it can't rely on named prepared statements.
In Python the app turns them off, with asyncpg's `statement_cache_size=0`.

### Types from server to client

A TypeScript client infers its types from the server's `uploads` object. The other servers export their routes as JSON
Schema (`python -m longshore_py schema`, `WriteSchema`, `write_schema`), and `longshore generate` in `js/src/generate.ts`
turns that into TypeScript.

## Code style

### Blank lines between logic blocks

Put an empty line before `if`/`for`/`while`/`switch`/`try`/`return`/`throw` and after every block statement. The first
statement in a block needs none before it, and the last needs none after it. A comment stays with the statement below it.

```ts
if (!user) {
  throw new ORPCError("UNAUTHORIZED");
}

if (user.role !== "superadmin") {
  throw new ORPCError("FORBIDDEN");
}

return fetchUsers();
```

Code samples in the docs and READMEs follow this too, but no linter checks them.

| Language | Checked by | Differences |
| --- | --- | --- |
| TypeScript | `@stylistic/padding-line-between-statements` in oxlint **(lint)** | An `if`, `for` or `while` without braces counts as a block |
| Go | `wsl_v5` with `after-block`, and `nlreturn` **(lint)** | `if err != nil` stays right below the line that sets `err`. The same goes for one assignment above any block that uses it |
| Python | `flake8-bas` **(lint)**, which can't fix anything itself | `match` is `switch`, and `raise` is `throw` |
| Rust | Nothing, so check it by hand | `match` is `switch`, and `loop` is `while`. The last expression of a block counts as `return`, and `let … else { … };` over several lines as a block |

## Package notes

- **TypeScript:** there is no formatter, so match the code around you. Imports end in `.ts`, and `node` runs the sources
  directly, so syntax that needs compiling, such as `enum`, is not allowed. A new entry point goes in both
  `js/tsdown.config.ts` and `exports` in `js/package.json`. SDKs and frameworks are optional peer dependencies, so only
  import one in its own entry point. `client.ts`, `hook.ts`, `react.ts`, `vue.ts`, `svelte.ts` and `solid.ts` run in
  browsers and can't use Node APIs. The four hooks return the same names, and what they share is in `hook.ts`. oxlint is
  used instead of ESLint because typescript-eslint doesn't support TypeScript 7.
- **Examples** import the built package. Run `npm run build` after editing `js/src/`, or they use the old code.
- **Python:** Google Cloud Storage, Azure, Dropbox, MySQL, MongoDB and Redis are optional extras. Only their own modules may
  import those packages.
- **Rust:** each store is a feature and must compile alone, and so is each state but Postgres. `rust/README.md` is also
  the crate documentation, so `cargo test` compiles its code blocks.
- **npm workspaces:** a new one must also be added to both stages of `examples/hono-ecs/Dockerfile`. `vue-tsc` can't run on
  TypeScript 7, so `examples/vue-app` uses 6. The override in the root `package.json` keeps the two versions apart.
- **Versions:** all packages share one version number, in `js/package.json`, `python/pyproject.toml` and `rust/Cargo.toml`.
  Go uses tags such as `go/v0.1.0`. Changes that users notice go in `CHANGELOG.md`.
