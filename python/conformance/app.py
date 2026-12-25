"""The app that spec/conformance tests. See spec/conformance/README.md."""

import asyncio
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any
from urllib.parse import urlsplit

import aiomysql
import asyncpg
from azure.storage.blob.aio import ContainerClient
from botocore.config import Config
from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel
from pymongo import AsyncMongoClient
from redis.asyncio import Redis
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Mount
from starlette.routing import Route as HttpRoute

from longshore_py import Longshore, Reject, Route, Store, Upload
from longshore_py.azure import AzureStore
from longshore_py.disk import DiskStore
from longshore_py.dropbox import DropboxStore
from longshore_py.gcs import GcsStore
from longshore_py.mongodb import MongodbState
from longshore_py.mysql import MysqlState
from longshore_py.postgres import PostgresState
from longshore_py.redis import RedisState
from longshore_py.s3 import S3Store
from longshore_py.sqlite import SqliteState
from longshore_py.state import State

pool: asyncpg.Pool
mysql_pool: Any


def open_store() -> tuple[Store, Callable[[], Awaitable[None]] | None]:
    """Returns the store that ``STORE`` names, and what closes it."""
    match os.environ["STORE"]:
        case "s3":
            s3 = S3Store(
                bucket=os.environ["S3_BUCKET"],
                region=os.environ["AWS_REGION"],
                endpoint_url=os.environ["S3_ENDPOINT"],
                config=Config(s3={"addressing_style": "path"}),
            )

            return s3, s3.close
        case "gcs":
            gcs = GcsStore(bucket=os.environ["GCS_BUCKET"], endpoint=os.environ["GCS_ENDPOINT"])

            return gcs, gcs.close
        case "azure":
            container = ContainerClient.from_container_url(os.environ["AZURE_CONTAINER_URL"])

            return AzureStore(container), container.close
        case "dropbox":
            dropbox = DropboxStore(
                app_key=os.environ["DROPBOX_APP_KEY"],
                app_secret=os.environ["DROPBOX_APP_SECRET"],
                refresh_token=os.environ["DROPBOX_REFRESH_TOKEN"],
                endpoint=os.environ["DROPBOX_ENDPOINT"],
            )

            return dropbox, dropbox.close
        case "disk":
            return DiskStore(os.environ["DISK_DIRECTORY"]), None
        case name:
            raise ValueError(f"unknown STORE: {name}")


def open_state() -> State:
    """Returns the state that ``STATE`` names."""
    match os.environ["STATE"]:
        case "postgres":
            return PostgresState(lambda: pool)
        case "redis":
            return RedisState(Redis.from_url(os.environ["STATE_URL"]))
        case "mysql":
            return MysqlState(lambda: mysql_pool)
        case "sqlite":
            return SqliteState(os.environ["STATE_URL"])
        case "mongodb":
            return MongodbState(AsyncMongoClient(os.environ["STATE_URL"]).get_default_database())
        case name:
            raise ValueError(f"unknown STATE: {name}")


store, close_store = open_store()
uploads = Longshore(store=store, state=open_state(), max_concurrent=4)


async def record(upload: Upload[Any], event: str, detail: str | int) -> int:
    insert = "insert into conformance_events (upload_id, event, detail) values ($1, $2, $3)"
    await pool.execute(insert, upload.id, event, str(detail))
    count = "select count(*) from conformance_events where upload_id = $1 and event = $2"

    return int(await pool.fetchval(count, upload.id, event))


class Camel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class VideoInput(Camel):
    project_id: str
    fail_start: bool = False
    fail_stored: int = 0
    fail_failed: int = 0
    slow_stored: int = 0


class Result(Camel):
    file_id: str
    size: int


@uploads.route("video", max_size="500MB", types=["video/mp4", "video/quicktime"])
class VideoRoute(Route[VideoInput, Result]):
    async def authorize(self, request: Request, input: VideoInput) -> str:
        user = request.headers.get("authorization", "").removeprefix("Bearer ")

        if not user:
            raise Reject(401)

        if user == "mallory":
            raise Reject(403)

        return user

    async def on_start(self, upload: Upload[VideoInput]) -> None:
        await record(upload, "start", upload.owner)

        if upload.input.fail_start:
            raise RuntimeError("failStart")

    async def on_stored(self, upload: Upload[VideoInput]) -> Result:
        calls = await record(upload, "stored", upload.file.size)
        await asyncio.sleep(upload.input.slow_stored / 1000)

        if calls <= upload.input.fail_stored:
            raise RuntimeError("failStored")

        return Result(file_id=upload.id, size=upload.file.size)

    async def on_failed(self, upload: Upload[VideoInput], reason: str) -> None:
        if await record(upload, "failed", reason) <= upload.input.fail_failed:
            raise RuntimeError("failFailed")


@uploads.route("notes", max_size="1MB", types=["text/plain"])
class NotesRoute(Route[None, Result]):
    public = True

    async def on_start(self, upload: Upload[None]) -> None:
        await record(upload, "start", upload.owner)

    async def on_stored(self, upload: Upload[None]) -> Result:
        await record(upload, "stored", upload.file.size)

        return Result(file_id=upload.id, size=upload.file.size)

    async def on_failed(self, upload: Upload[None], reason: str) -> None:
        await record(upload, "failed", reason)


async def health(request: Request) -> PlainTextResponse:
    return PlainTextResponse("ok")


async def cleanup(request: Request) -> JSONResponse:
    return JSONResponse(await uploads.cleanup(older_than=f"{request.query_params['olderThan']}m"))


@asynccontextmanager
async def lifespan(_: Starlette) -> AsyncIterator[None]:
    global pool, mysql_pool

    if os.environ["STATE"] == "mysql":
        url = urlsplit(os.environ["STATE_URL"])
        server = {"host": url.hostname, "port": url.port, "user": url.username, "password": url.password}
        mysql_pool = await aiomysql.create_pool(**server, db=url.path[1:])

    async with asyncpg.create_pool(os.environ["DATABASE_URL"]) as pool:
        yield

    if close_store:
        await close_store()


app = Starlette(
    lifespan=lifespan,
    routes=[
        HttpRoute("/health", health),
        HttpRoute("/cleanup", cleanup, methods=["POST"]),
        HttpRoute("/api/upload", uploads.asgi("/api/upload")),
        Mount("/api/upload", uploads.asgi()),
    ],
)
