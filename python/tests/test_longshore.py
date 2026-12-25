import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.routing import Mount

from longshore_py import Longshore, Route, Upload
from longshore_py._spec import (
    MONGODB_OPERATIONS,
    MYSQL_QUERIES,
    QUERIES,
    REDIS_SCRIPT,
    SQLITE_QUERIES,
    type_allowed,
)
from longshore_py.disk import DiskStore
from longshore_py.postgres import PostgresState
from longshore_py.s3 import S3Store
from longshore_py.store import PART_SIZE

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


class FakePool:
    """Answers every query with ``record``, or raises it."""

    def __init__(self, record: Any = None) -> None:
        self.record = record

    async def fetchrow(self, query: str, *args: Any) -> Any:
        if isinstance(self.record, Exception):
            raise self.record

        return self.record


async def call(
    app: Any,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: list[bytes] | None = None,
    **scope: str,
) -> tuple[int, bytes, list[str]]:
    """Sends a request to an ASGI app. Also returns the order in which the app read the body and answered."""
    chunks = body or [b""]
    order: list[str] = []
    status, answer = 0, b""

    async def receive() -> dict[str, Any]:
        order.append("read")
        data = chunks.pop(0)

        return {"type": "http.request", "body": data, "more_body": bool(chunks)}

    async def send(message: Any) -> None:
        nonlocal status, answer
        status = message.get("status", status)
        answer += message.get("body", b"")

        if message["type"] == "http.response.body":
            order.append("answer" if message.get("more_body") else "end")

    raw = [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()]
    await app(
        {"type": "http", "method": method, "path": path, "headers": raw, "query_string": b"", **scope}, receive, send
    )

    return status, answer, order


def uploads() -> Longshore:
    pool: Any = None  # Nothing here talks to Postgres or S3.

    return Longshore(store=S3Store(bucket="b", region="us-east-1"), state=PostgresState(pool))


class Public(Route[None, None]):
    public = True

    async def on_stored(self, upload: Upload[None]) -> None: ...


class NoAuthorize(Route[None, None]):
    async def on_stored(self, upload: Upload[None]) -> None: ...


class Both(Route[None, None]):
    public = True

    async def authorize(self, request: Request, input: None) -> str:
        return "a"

    async def on_stored(self, upload: Upload[None]) -> None: ...


class NoStored(Route[None, None]):
    async def authorize(self, request: Request, input: None) -> str:
        return "a"


class NoTypes(Route):  # type: ignore[type-arg]
    public = True

    async def on_stored(self, upload: Upload[Any]) -> None: ...


@pytest.mark.parametrize(
    ("problem", "route", "options"),
    [
        ("authorize", NoAuthorize, {}),
        ("both authorize and public", Both, {}),
        ("on_stored", NoStored, {}),
        ("Route\\[Input, Output\\]", NoTypes, {}),
        ("types", Public, {"types": []}),
        ("max_size", Public, {"max_size": "5 apples"}),
        ("max_size", Public, {"max_size": 0}),
        ("80 GB", Public, {"max_size": "81GB"}),
        ("name", Public, {"name": "a/b"}),
    ],
)
def test_bad_routes_fail_when_registered(problem: str, route: type[Route[Any, Any]], options: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match=problem):
        uploads().route(**{"name": "a", "max_size": "1MB", "types": ["image/png"], **options})(route)


def test_max_concurrent_must_allow_an_upload() -> None:
    with pytest.raises(ValueError, match="max_concurrent"):
        Longshore(store=DiskStore("."), state=PostgresState(FakePool()), max_concurrent=0)


def test_a_route_is_registered_once() -> None:
    app = uploads()
    app.route("a", max_size=1, types=["image/png"])(Public)
    with pytest.raises(ValueError, match="twice"):
        app.route("a", max_size=1, types=["image/png"])(Public)


@pytest.mark.parametrize(
    ("head", "declared", "allowed"),
    [
        (b"\xff\xd8\xff\xe0", "image/jpeg", True),
        (b"RIFF1234WEBP", "image/webp", True),
        (b"RIFF1234WAVE", "image/webp", False),
        (b"\0\0\0\x14ftypqt  ", "video/quicktime", True),
        (b"\0\0\0\x14ftypqt  ", "video/mp4", False),
        (b"PK\3\4....\0word/document.xml", DOCX, True),
        (b"PK\3\4....\0password/notes.txt", "application/zip", True),
        (b"PK\3\4" + b"." * 26 + b"[Content_Types].xml" + b"x" * 9000 + b"word/document.xml", DOCX, True),
        (b"PK\3\4" + b"." * 26 + b"a.txt" + b"x" * 9000 + b"word/document.xml", "application/zip", True),
        (b"The free software", "text/plain", True),
        (b"\0\0\4\0free", "video/quicktime", True),
        (b"a,b\n1,2", "text/csv", True),
        (b"PK\3\4....\0word/notes.txt", "application/zip", True),
        (b"\0\0\1\0\1\0\x10\x10\0\0", "image/x-icon", True),
        (b"\0\0\1\0free", "video/quicktime", True),
        (b"col,mdate,val", "text/csv", True),
        (b"ID3,name", "text/csv", True),
        (b"\x12\x34\x56\x78mdat", "video/quicktime", True),
        (b"\x12\x34\x56\x78mdat", "video/mp4", False),
        (b"<html>", "image/png", False),
    ],
)
def test_types_are_detected(head: bytes, declared: str, allowed: bool) -> None:
    assert type_allowed(head, declared, [declared]) is allowed


def test_every_shared_query_is_loaded() -> None:
    assert len(QUERIES) == 12
    assert all(
        "$1" in sql and "--" not in sql
        for sql in [*QUERIES.values(), *MYSQL_QUERIES.values(), *SQLITE_QUERIES.values()]
    )
    assert {name.removesuffix("_row") for name in MYSQL_QUERIES} == set(QUERIES)
    assert set(SQLITE_QUERIES) == set(MONGODB_OPERATIONS) == set(QUERIES)
    # That one is what the script does if it is none of the others.
    assert all(f'operation == "{name}"' in REDIS_SCRIPT for name in QUERIES if name != "mark_failed")


class VideoInput(BaseModel):
    project_id: str
    note: str = ""


class VideoResult(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)
    file_id: str
    tags: list[str] = Field(default_factory=list)


def test_the_schema_uses_the_names_that_travel_as_json() -> None:
    app = uploads()

    @app.route("video", max_size="1MB", types=["video/mp4"])
    class Video(Route[VideoInput, VideoResult]):
        async def authorize(self, request: Request, input: VideoInput) -> str:
            return "a"

        async def on_stored(self, upload: Upload[VideoInput]) -> VideoResult:
            return VideoResult(file_id=upload.id)

    app.route("notes", max_size="1MB", types=["text/plain"])(Public)
    schema = app.schema()
    assert schema["longshore"] == 1
    video = schema["routes"]["video"]
    assert video["input"]["required"] == ["project_id"]
    assert list(video["output"]["properties"]) == ["fileId", "tags"]
    assert video["output"]["required"] == ["fileId"]
    assert schema["routes"]["notes"] == {"input": {}, "output": {"type": "null"}}


def test_work_survives_a_cancelled_request() -> None:
    async def scenario() -> list[str]:
        done: list[str] = []

        async def hook() -> None:
            await asyncio.sleep(0.01)
            done.append("stored")

        request = asyncio.create_task(uploads()._detached(hook()))
        await asyncio.sleep(0)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request

        await asyncio.sleep(0.05)

        return done

    assert asyncio.run(scenario()) == ["stored"]


def test_disk_keeps_a_file_out_of_sight_until_it_is_complete(tmp_path: Path) -> None:
    async def scenario() -> None:
        store = DiskStore(tmp_path)
        key = "uploads/video/a"
        first = bytearray(b"\1" * PART_SIZE)

        id = await store.create(key, "video/mp4")
        await store.put_part(key, id, 2, bytearray(b"999"))
        await store.put_part(key, id, 1, first)
        await store.put_part(key, id, 2, bytearray(b"222"))
        assert await store.size(key) is None

        for _ in range(2):
            await store.complete(key, id, [])

        assert await store.size(key) == PART_SIZE + 3
        assert (tmp_path / key).read_bytes() == first + b"222"

        await store.abort(key, id)
        assert await store.size(key) == PART_SIZE + 3

        for _ in range(2):
            await store.delete(key)

        assert await store.size(key) is None
        # A server that doesn't share the directory must not start a file in the middle.
        with pytest.raises(FileNotFoundError):
            await store.put_part(key, id, 2, first)

    asyncio.run(scenario())


def served(record: Any = None) -> Longshore:
    app = Longshore(store=DiskStore("unused"), state=PostgresState(FakePool(record)))
    app.route("a", max_size="100MB", types=["text/plain"])(Public)

    return app


@pytest.mark.parametrize(
    ("method", "path", "root_path", "status"),
    [
        ("GET", "/api/upload", "", 200),
        ("GET", "/api/upload/", "", 200),
        ("GET", "/", "", 404),
        ("OPTIONS", "/other", "", 404),
        ("OPTIONS", "/api/uploads", "", 404),
        ("GET", "/v1/api/upload", "/v1", 200),
        ("GET", "/api/upload", "/v1", 200),  # A proxy removed the root path.
        ("GET", "/v1", "/v1", 404),
    ],
)
def test_only_its_own_path_is_served(method: str, path: str, root_path: str, status: int) -> None:
    app = served().asgi("/api/upload")
    assert asyncio.run(call(app, method, path, root_path=root_path))[0] == status


def test_a_mount_behind_a_proxy_that_removes_the_root_path() -> None:
    app = Starlette(routes=[Mount("/api/upload", served().asgi())])

    for path in ("/v1/api/upload/", "/api/upload/"):
        assert asyncio.run(call(app, "GET", path, root_path="/v1"))[0] == 200


CREATE = {
    "Tus-Resumable": "1.0.0",
    "Upload-Length": "9",
    "Upload-Metadata": "route YQ==,filetype dGV4dC9wbGFpbg==",
}


def test_a_refused_body_is_read_before_the_answer_ends() -> None:
    headers = {**CREATE, "Tus-Resumable": "0", "Content-Length": "9"}
    status, body, order = asyncio.run(call(served().asgi(), "POST", "/", headers, [b"abc", b"def", b"ghi"]))
    assert (status, order) == (412, ["answer", "read", "read", "read", "end"])
    assert json.loads(body)["error"]["code"] == "unsupported_version"
    # Without a body there is nothing to wait for.
    assert asyncio.run(call(served().asgi(), "POST", "/", {"Tus-Resumable": "0"}))[2] == ["end"]


def test_the_rest_of_a_body_is_read_up_to_a_limit() -> None:
    chunks = [b"x" * PART_SIZE] * 20
    headers = {"Tus-Resumable": "0", "Content-Length": str(20 * PART_SIZE)}
    _, _, order = asyncio.run(call(served().asgi(), "POST", "/", headers, chunks))
    assert order == ["answer", *["read"] * 8, "end"]


@pytest.mark.parametrize(("sqlstate", "status"), [("22P05", 400), ("53300", 502)])
def test_input_that_postgres_refuses_is_invalid(sqlstate: str, status: int, tmp_path: Path) -> None:
    error = RuntimeError("refused")
    error.sqlstate = sqlstate  # type: ignore[attr-defined]
    app = Longshore(store=DiskStore(tmp_path), state=PostgresState(FakePool(error)))
    app.route("a", max_size="1MB", types=["text/plain"])(Public)
    assert asyncio.run(call(app.asgi(), "POST", "/", CREATE))[0] == status
    assert not [path for path in tmp_path.rglob("*") if path.is_file()]


def test_a_stored_upload_without_a_result() -> None:
    id = "6f1c1f1e-0000-4000-8000-000000000000"
    row = (id, "a", "k", "public", "{}", None, "text/plain", 1, 1, "m", "[]", "stored", None, None)
    status, body, _ = asyncio.run(call(served(row).asgi(), "POST", f"/{id}/finish", {"X-Longshore": "1"}))
    assert (status, json.loads(body)) == (200, {"uploadId": id, "data": None})


def test_only_routes_without_input_export_an_empty_schema() -> None:
    class Anything(Route[Any, None]):
        public = True

        async def on_stored(self, upload: Upload[Any]) -> None: ...

    app = served()
    app.route("b", max_size=1, types=["text/plain"])(Anything)
    routes = app.schema()["routes"]
    assert (routes["a"]["input"], routes["b"]["input"]) == ({}, True)
