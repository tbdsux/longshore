# longshore-py

```bash
pip install longshore-py
```

The `-py` matters: plain `longshore` on PyPI is a different project.

Typed, resumable uploads through your own ASGI server into S3, Google Cloud Storage, Azure Blob Storage, Dropbox or a
directory. The browser never talks to the storage, uploads survive dropped connections and deploys, and an upload counts
as done only when your code has run. Works with FastAPI, Starlette and any other ASGI app on Python 3.11 or later.

## 1. Create the table

Add [`schema.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.sql) to your migrations. Longshore keeps
upload state and locks there, so any number of processes can serve one upload. For MySQL and SQLite,
use [`schema.mysql.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.mysql.sql) or
[`schema.sqlite.sql`](https://github.com/tbdsux/longshore/blob/main/spec/schema.sqlite.sql). MongoDB, Redis and Valkey
need none.

## 2. Define routes

```python
# uploads.py
import asyncpg
from longshore_py import Longshore, Reject, Route, Upload
from longshore_py.postgres import PostgresState
from longshore_py.s3 import S3Store
from pydantic import BaseModel
from starlette.requests import Request

pool: asyncpg.Pool  # Created when the app starts, below.

store = S3Store(bucket="my-bucket", region="eu-west-1")
uploads = Longshore(store=store, state=PostgresState(lambda: pool))


class VideoInput(BaseModel):
    project_id: str


class VideoResult(BaseModel):
    file_id: str


@uploads.route("video", max_size="500MB", types=["video/mp4", "video/quicktime"])
class VideoRoute(Route[VideoInput, VideoResult]):
    async def authorize(self, request: Request, input: VideoInput) -> str:
        user = await current_user(request)

        if user is None:
            raise Reject(401)

        if not await can_edit(user.id, input.project_id):
            raise Reject(403)

        return user.id

    async def on_start(self, upload: Upload[VideoInput]) -> None:
        await files.create(id=upload.id, key=upload.key, user_id=upload.owner)

    async def on_stored(self, upload: Upload[VideoInput]) -> VideoResult:
        await files.mark_ready(upload.id, size=upload.file.size)
        await queue.enqueue_once("process-video", job_id=upload.id)

        return VideoResult(file_id=upload.id)

    async def on_failed(self, upload: Upload[VideoInput], reason: str) -> None:
        await files.mark_failed(upload.id, reason)
```

- `authorize` runs on every request for an upload, and the owner it returns must stay the same. Any exception rejects
  the request: with 401 if it has a `status_code` or `status` of 401, with 403 otherwise. Don't read the request body.
- A route without `authorize` fails when it is registered. Set `public = True` on the class instead to let anyone
  upload.
- Use `Route[None, Result]` for a route that takes no input.
- `S3Store` passes extra options to the boto3 client, such as `endpoint_url`.
- `store` can also be `longshore_py.gcs.GcsStore` (install `longshore-py[gcs]`), `longshore_py.azure.AzureStore` (install
  `longshore-py[azure]`), `longshore_py.dropbox.DropboxStore` (install `longshore-py[dropbox]`) or
  `longshore_py.disk.DiskStore`. See
  [Choose where files go](https://longshore.tbdh.dev/guides/storage/).
- `state` can also be `longshore_py.sqlite.SqliteState`, `longshore_py.mysql.MysqlState` (install `longshore-py[mysql]`),
  `longshore_py.mongodb.MongodbState` (install `longshore-py[mongodb]`) or `longshore_py.redis.RedisState` (install
  `longshore-py[redis]`), which works with Valkey too. See
  [Store upload progress](https://longshore.tbdh.dev/guides/progress/).
- `Longshore(max_concurrent=20)` limits how many requests carry file bytes at once in one process. Each needs about
  8 MB of memory.
- Behind PgBouncer in transaction mode, create the pool with `statement_cache_size=0`.

## 3. Mount it

```python
# app.py
from contextlib import asynccontextmanager

import asyncpg
import uploads
from fastapi import FastAPI


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with asyncpg.create_pool(DATABASE_URL) as uploads.pool:
        yield

    await uploads.store.close()


app = FastAPI(lifespan=lifespan)
app.add_route("/api/upload", uploads.uploads.asgi("/api/upload"))
app.mount("/api/upload", uploads.uploads.asgi())
```

The `add_route` line is for FastAPI and Starlette, whose `mount` answers `/api/upload` itself with a redirect to
`/api/upload/`. Without it every create request is sent twice, and the redirect breaks behind a load balancer that ends TLS.
In an ASGI app without mounting, send every path under `/api/upload` to `uploads.asgi("/api/upload")`.

## 4. Use it in the browser

Install the client with `npm install longshore`, then generate its types from your routes:

```bash
python -m longshore_py schema uploads:uploads > longshore.json
```

```bash
npx longshore generate longshore.json --out src/uploads.gen.ts
```

```tsx
import { createUploadHook } from "longshore/react"; // or "longshore/vue", "longshore/svelte" or "longshore/solid"
import type { Uploads } from "./uploads.gen";

const useUpload = createUploadHook<Uploads>({ endpoint: "/api/upload" });
```

Field names stay as the server declares them, here `project_id` and `file_id`. Pydantic aliases are respected.

## Write safe hooks

- `on_stored` and `on_failed` can run more than once, for example when a process dies before the result is saved. Make
  a repeat harmless: set a status instead of adding to a count, and use the upload ID as the job ID.
- Queues forget job IDs, so workers should also check whether the file was already processed.
- If `on_stored` raises, the file is kept and the client tries again.
- Hooks get no request, because cleanup can run them too. They keep running when the client disconnects.
- Don't block the event loop. A lock that isn't renewed for 15 seconds is lost.
- Errors behind a 500 or 502 are logged to the `longshore_py` logger and never sent to the client.

## Run cleanup

Call this on a schedule, such as every five minutes. It finishes uploads whose bytes all arrived but whose browser went
away, and expires those without progress for `older_than`. Several processes can run it at the same time.

```python
await uploads.cleanup(older_than="24h")  # {"finished": 1, "expired": 3}
```

If your hooks keep failing for an upload, cleanup tries again for a week. The file stays in your storage after that.

## Deploy

[The deploy guide](https://longshore.tbdh.dev/guides/deploy/) covers storage permissions, the
lifecycle rule, CORS and platform settings. [`examples/fastapi`](https://github.com/tbdsux/longshore/tree/main/examples/fastapi)
is a complete app.
