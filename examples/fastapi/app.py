"""The video route from examples/README.md, on FastAPI."""

import asyncio
import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import asyncpg
from botocore.config import Config
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from longshore_py import Longshore, Reject, Route, Upload
from longshore_py.postgres import PostgresState
from longshore_py.s3 import S3Store
from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel
from starlette.requests import Request

log = logging.getLogger("uploads")
pool: asyncpg.Pool
endpoint = os.environ.get("S3_ENDPOINT")
store = S3Store(
    bucket=os.environ.get("S3_BUCKET", "longshore"),
    region=os.environ.get("AWS_REGION", "us-east-1"),
    endpoint_url=endpoint,
    config=Config(s3={"addressing_style": "path"}) if endpoint else None,
)
uploads = Longshore(store=store, state=PostgresState(lambda: pool))


class Camel(BaseModel):
    """Travels as camelCase JSON, so the React app is the same for every backend."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class VideoInput(Camel):
    project_id: str


class VideoResult(Camel):
    file_id: str


@uploads.route("video", max_size="500MB", types=["video/mp4", "video/quicktime"])
class VideoRoute(Route[VideoInput, VideoResult]):
    async def authorize(self, request: Request, input: VideoInput) -> str:
        # Demo only: use your own session or token check here.
        user = request.headers.get("authorization", "").removeprefix("Bearer ")

        if not user:
            raise Reject(401)

        return user

    async def on_start(self, upload: Upload[VideoInput]) -> None:
        await pool.execute(
            "insert into files (id, key, user_id, project_id) values ($1, $2, $3, $4)",
            upload.id,
            upload.key,
            upload.owner,
            upload.input.project_id,
        )

    async def on_stored(self, upload: Upload[VideoInput]) -> VideoResult:
        # Both statements give the same outcome when they run twice.
        await pool.execute("update files set status = 'ready', size = $2 where id = $1", upload.id, upload.file.size)
        await pool.execute("insert into jobs (id, name) values ($1, 'process-video') on conflict do nothing", upload.id)

        return VideoResult(file_id=upload.id)

    async def on_failed(self, upload: Upload[VideoInput], reason: str) -> None:
        await pool.execute("update files set status = 'failed', reason = $2 where id = $1", upload.id, reason)


async def clean_up() -> None:
    while True:
        await asyncio.sleep(300)

        try:
            await uploads.cleanup(older_than="24h")
        except Exception:
            log.exception("cleanup failed")


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    global pool
    async with asyncpg.create_pool(os.environ["DATABASE_URL"]) as pool:
        cleaner = asyncio.create_task(clean_up())
        yield
        cleaner.cancel()

    await store.close()


app = FastAPI(lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.environ.get("WEB_ORIGIN", "http://localhost:3000")],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Location", "Upload-Offset", "Upload-Length", "Retry-After"],
)


@app.get("/health")
async def health() -> str:
    return "ok"


# The exact route keeps Starlette from redirecting /api/upload to /api/upload/.
app.add_route("/api/upload", uploads.asgi("/api/upload"))
app.mount("/api/upload", uploads.asgi())
