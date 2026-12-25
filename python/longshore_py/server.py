import asyncio
import base64
import contextlib
import json
import logging
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from typing import Any, NoReturn, TypeVar, get_args, get_origin

import pydantic_core
from pydantic import TypeAdapter, ValidationError
from starlette.datastructures import Headers
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse, Response
from starlette.types import Message, Receive, Scope, Send

from ._spec import type_allowed
from .errors import STATUSES, ErrorCode, LongshoreError
from .route import File, Reason, Route, Upload
from .state import Row, State
from .store import PART_SIZE, Store

MAX_PARTS = 10_000
MAX_METADATA = 8 * 1024
RENEW_SECONDS = 2
# Every SLOW_BYTES of a chunk must arrive within SLOW_SECONDS.
SLOW_SECONDS = 60
SLOW_BYTES = 512 * 1024
# How long a chunk that must stop waits for the store. Shorter than a lock's lifetime.
LATE_SECONDS = 10
# Cleanup gives up on failing hooks and input after this long.
GIVE_UP_SECONDS = 7 * 86_400
DRAIN_SECONDS = 60
DRAIN_BYTES = 64 * 1024 * 1024
CHUNK_TYPE = "application/offset+octet-stream"
UUID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)

T = TypeVar("T")
RouteClass = TypeVar("RouteClass", bound=type[Route[Any, Any]])
log = logging.getLogger("longshore_py")


@dataclass(frozen=True)
class _Resolved:
    name: str
    max_size: int
    types: list[str]
    hooks: Route[Any, Any]
    input: TypeAdapter[Any] | None
    output: TypeAdapter[Any]


@dataclass(frozen=True)
class _Loaded:
    row: Row
    route: _Resolved
    upload: Upload[Any]


def _fail(code: ErrorCode, message: str) -> NoReturn:
    raise LongshoreError(code, message)


def _locked() -> NoReturn:
    _fail("locked", "Another request is using this upload")


def _require(request: Request, header: str, value: str) -> None:
    if request.headers.get(header) != value:
        _fail("unsupported_version", f"{header} must be {value}")


def _normalize_type(value: str) -> str:
    return value.split(";")[0].strip().lower()


def _parse_size(size: int | str) -> int:
    if isinstance(size, int):
        return size

    match = re.fullmatch(r"(\d+(?:\.\d+)?)(KB|MB|GB)", size)

    if not match:
        raise ValueError(f"invalid max_size: {size}")

    return int(float(match[1]) * 1024 ** (["KB", "MB", "GB"].index(match[2]) + 1))


def _parse_metadata(header: str) -> dict[str, str]:
    if len(header) > MAX_METADATA:
        _fail("invalid_input", "Upload-Metadata is over 8 KB")

    values: dict[str, str] = {}

    for pair in header.split(","):
        key, _, value = pair.strip().partition(" ")

        if not key:
            continue

        try:
            text = base64.b64decode(value, validate=True).decode()
        except ValueError:
            _fail("invalid_input", f"Upload-Metadata has an invalid value for {key}")

        if "\0" in text:
            _fail("invalid_input", f"Upload-Metadata has an invalid value for {key}")

        values[key] = text

    return values


def _parse_integer(value: str | None, header: str) -> int:
    if value is None or not re.fullmatch(r"[0-9]{1,16}", value) or int(value) >= 2**53:
        _fail("invalid_input", f"{header} is missing or invalid")

    return int(value)


def _parse_input(route: _Resolved, text: str) -> Any:
    if route.input is None:
        return None

    try:
        return route.input.validate_json(text)
    except ValidationError as error:
        problem = error.errors(include_url=False, include_input=False)[0]
        _fail("invalid_input", ": ".join([*map(str, problem["loc"]), problem["msg"]]))


async def _authorize(route: _Resolved, request: Request, input: Any) -> str:
    if route.hooks.public:
        return "public"

    try:
        owner: object = await route.hooks.authorize(request, input)
    except Exception as error:
        status = getattr(error, "status_code", None) or getattr(error, "status", None)

        if status == 401:
            _fail("unauthorized", "Sign in to upload")

        if status != 403:
            log.exception("authorize for route %r raised", route.name)

        _fail("forbidden", "You can't use this upload")

    if not isinstance(owner, str) or not owner:
        log.error("authorize for route %r returned no owner: %r", route.name, owner)
        _fail("forbidden", "You can't use this upload")

    return owner


@contextmanager
def _hook(name: str) -> Iterator[None]:
    try:
        yield
    except Exception:
        log.exception("%s failed", name)
        _fail("callback_failed", "The server could not process this upload")


async def _logged(message: str, work: Awaitable[object]) -> None:
    try:
        await work
    except Exception:
        log.exception("%s", message)


def _to_upload(row: Row, input: Any) -> Upload[Any]:
    return Upload(row.id, row.key, row.owner, input, File(row.file_name, row.content_type, row.size))


async def _unless(
    lost: asyncio.Future[None], work: Awaitable[T], seconds: float | None = None, *, patience: float = 0
) -> T:
    """Runs ``work``, but stops it once the lock is lost, or with a ``TimeoutError`` after that many seconds.

    With ``patience``, work that is running when the lock is lost gets that many seconds to end first.
    """
    task = asyncio.ensure_future(work)
    await asyncio.wait((task, lost), return_when=asyncio.FIRST_COMPLETED, timeout=seconds)

    if patience:
        await asyncio.wait((task,), timeout=patience)

    if not task.done() or (lost.done() and not patience):
        task.cancel()
        await asyncio.wait((task,))

        if not lost.done():
            raise TimeoutError

        _locked()

    try:
        return task.result()
    finally:
        # Otherwise a raised error and this frame hold each other, and the 8 MB part buffer with them.
        del task


def _is_empty(request: Request) -> bool:
    return request.headers.get("content-length") == "0"


def _error_response(error: LongshoreError) -> Response:
    headers = {}

    if error.code == "busy":
        headers["Retry-After"] = "5"

    if error.code == "unsupported_version":
        headers["Tus-Version"] = "1.0.0"

    body = {"error": {"code": error.code, "message": error.message}}

    return JSONResponse(body, STATUSES[error.code], headers)


class _App:
    # Starlette only treats an endpoint as an ASGI app when it is an object, not a function.
    def __init__(self, serve: Callable[[Request, str, str], Awaitable[Response]], base_path: str) -> None:
        self._serve = serve
        self._base_path = base_path.rstrip("/")

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            raise RuntimeError(f"longshore_py doesn't handle {scope['type']} connections")

        root = scope.get("root_path", "").rstrip("/") + self._base_path
        # A proxy may remove the root path of the app, which FastAPI's root_path option allows. Mounts are never removed.
        outside = scope.get("app_root_path", scope.get("root_path", "")).rstrip("/")
        path: str = scope["path"]

        if path != outside and not path.startswith(f"{outside}/"):
            path = outside + path

        headers = Headers(scope=scope)
        unread = headers.get("content-length", "0") != "0" or "transfer-encoding" in headers

        async def tracked() -> Message:
            nonlocal unread
            message = await receive()
            unread = message["type"] == "http.request" and message.get("more_body", False)

            return message

        async def send_and_drain(message: Message) -> None:
            # A server may close the connection once the answer is complete, which hides it from a browser that is still
            # sending. So send all of it, read the rest of the body, and only then say that it is complete.
            if message["type"] == "http.response.body" and unread:
                await send({**message, "more_body": True})
                await _drain(tracked)
                message = {"type": "http.response.body"}

            await send(message)

        response = await self._serve(Request(scope, tracked), root, path)
        await response(scope, tracked, send_and_drain)


async def _drain(receive: Receive) -> None:
    left = DRAIN_BYTES
    with contextlib.suppress(TimeoutError):
        async with asyncio.timeout(DRAIN_SECONDS):
            while left > 0:
                message = await receive()
                left -= len(message.get("body", b""))

                if not message.get("more_body", False):
                    return


class Longshore:
    def __init__(self, *, store: Store, state: State, max_concurrent: int = 20) -> None:
        """``max_concurrent`` limits requests carrying file bytes in this process. Each holds about 8 MB."""
        if max_concurrent < 1:
            raise ValueError("longshore: max_concurrent must be at least 1")

        self._store = store
        self._state = state
        self._max_concurrent = max_concurrent
        self._active = 0
        self._routes: dict[str, _Resolved] = {}
        self._tasks: set[asyncio.Task[Any]] = set()

    def route(self, name: str, *, max_size: int | str, types: list[str]) -> Callable[[RouteClass], RouteClass]:
        """Registers a ``Route`` class. ``max_size`` is in bytes, or a string such as ``"500MB"``."""

        def register(cls: RouteClass) -> RouteClass:
            def invalid(problem: str) -> NoReturn:
                raise ValueError(f'longshore: route "{name}" {problem}')

            if not re.fullmatch(r"[\w-]+", name, re.ASCII):
                invalid("may only use letters, digits, - and _ in its name")

            if name in self._routes:
                invalid("is registered twice")

            try:
                size = _parse_size(max_size)
            except ValueError as error:
                invalid(f"has an {error}")

            if size <= 0:
                invalid(f"has an invalid max_size: {max_size}")

            if size > PART_SIZE * MAX_PARTS:
                invalid("has a max_size over the limit of 80 GB, which is 10,000 parts of 8 MB")

            if not types:
                invalid("needs at least one entry in types")

            if cls.authorize is Route.authorize and not cls.public:
                invalid("has no authorize. Set public = True to let anyone upload")

            if cls.authorize is not Route.authorize and cls.public:
                invalid("has both authorize and public = True, which would skip it")

            if cls.on_stored is Route.on_stored:
                invalid("has no on_stored")

            bases = (base for parent in cls.__mro__ for base in vars(parent).get("__orig_bases__", ()))
            arguments = next((get_args(base) for base in bases if get_origin(base) is Route), None)

            if arguments is None:
                invalid("must inherit from Route[Input, Output]")

            input, output = arguments
            self._routes[name] = _Resolved(
                name=name,
                max_size=size,
                types=[_normalize_type(type) for type in types],
                hooks=cls(),
                input=None if input is type(None) else TypeAdapter(input),
                output=TypeAdapter(output),
            )

            return cls

        return register

    # Any, because Starlette's add_route takes an ASGI app but its type hints only allow functions.
    def asgi(self, base_path: str = "") -> Any:
        """The ASGI app. ``base_path`` is only needed where it is served without being mounted."""
        return _App(self._serve, base_path)

    def schema(self) -> dict[str, Any]:
        """Describes every route for ``npx longshore generate``."""
        return {
            "longshore": 1,
            "routes": {
                route.name: {
                    # Only a route without input exports {}.
                    "input": (route.input.json_schema(mode="validation") or True) if route.input else {},
                    "output": route.output.json_schema(mode="serialization"),
                }
                for route in self._routes.values()
            },
        }

    async def cleanup(self, *, older_than: str) -> dict[str, int]:
        """Finishes uploads whose bytes all arrived and expires the rest. Run it on a schedule."""
        match = re.fullmatch(r"(\d+(?:\.\d+)?)([mhd])", older_than)

        if not match:
            raise ValueError(f"longshore: invalid older_than: {older_than}")

        seconds = float(match[1]) * {"m": 60, "h": 3_600, "d": 86_400}[match[2]]
        counts = {"finished": 0, "expired": 0}
        after = str(uuid.UUID(int=0))

        while row := await self._detached(self._clean_next(after, seconds, counts)):
            after = row.id

        return counts

    async def _clean_next(self, after: str, seconds: float, counts: dict[str, int]) -> Row | None:
        token = str(uuid.uuid4())
        row = await self._state.lock_stale(token, after, seconds)

        if row is None:
            return None

        try:
            async with self._hold(row, token, yields=False):
                finished = await self._end(row, token, seconds)

            counts["finished" if finished else "expired"] += 1
        except Exception as error:
            # _finish_upload ends an upload without a usable object, and then says so with this error.
            if isinstance(error, LongshoreError) and error.code == "expired":
                counts["expired"] += 1
            else:
                log.exception("cleanup could not end upload %s", row.id)

        return row

    async def _end(self, row: Row, token: str, seconds: float) -> bool:
        """Finishes or expires an upload for cleanup. Returns whether it finished."""
        route = self._routes.get(row.route)

        if route is None:
            # Cleanup takes complete uploads after a minute. That is too early here, because a server that is about to be
            # updated doesn't know the newest routes.
            if not await self._expire_without_hook(row, token, seconds):
                _fail("unknown_route", "No upload route with that name")

            return False

        loaded = None

        try:
            loaded = _Loaded(row, route, _to_upload(row, _parse_input(route, row.input)))

            if row.stored_bytes == row.size:
                await self._finish_upload(loaded, token, cleaning=True)

                return True

            await self._fail_upload(loaded, token, "expired")
        except LongshoreError as error:
            # Only the hooks and the input can't recover by themselves. A store or database that fails can come back.
            stuck = error.code in ("callback_failed", "invalid_input")

            if not stuck or not await self._expire_without_hook(row, token, max(seconds, GIVE_UP_SECONDS)):
                raise

            log.exception("cleanup gave up on upload %s", row.id)

            if loaded:
                await _logged("on_failed failed", loaded.route.hooks.on_failed(loaded.upload, "expired"))

        return False

    async def _detached(self, work: Coroutine[Any, Any, T]) -> T:
        """Lets ``work`` run to its end even if the caller is cancelled, so no hook stops halfway."""
        task = asyncio.create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

        return await asyncio.shield(task)

    async def _serve(self, request: Request, root: str, path: str) -> Response:
        return await self._detached(self._respond(request, root, path))

    async def _respond(self, request: Request, root: str, path: str) -> Response:
        try:
            response = await self._dispatch(request, root, path)
        except LongshoreError as error:
            response = _error_response(error)
        except Exception:
            log.exception("request failed")
            response = _error_response(LongshoreError("storage_failed", "Storage is unavailable"))

        response.headers["Tus-Resumable"] = "1.0.0"

        return response

    async def _dispatch(self, request: Request, root: str, path: str) -> Response:
        if path != root and not path.startswith(f"{root}/"):
            _fail("not_found", "No such upload")

        method = request.headers.get("x-http-method-override", request.method)
        parts = [part for part in path.removeprefix(root).split("/") if part]
        # Only Postgres ignores the case of an ID.
        parts[:1] = [id.lower() for id in parts[:1]]

        match method, parts:
            case "OPTIONS", _ if len(parts) <= 2:
                return self._options()
            case "GET", []:
                routes = {r.name: {"maxSize": r.max_size, "types": r.types} for r in self._routes.values()}

                return JSONResponse({"routes": routes})
            case "POST", []:
                _require(request, "Tus-Resumable", "1.0.0")

                return await self._create(request, root)
            case "PATCH", [id]:
                _require(request, "Tus-Resumable", "1.0.0")

                return await self._patch(request, id)
            case "HEAD", [id]:
                _require(request, "Tus-Resumable", "1.0.0")

                return await self._head(request, id)
            case "DELETE", [id]:
                _require(request, "Tus-Resumable", "1.0.0")

                return await self._cancel(request, id)
            case "POST", [id, "finish"]:
                _require(request, "X-Longshore", "1")

                return await self._finish(request, id)

        _fail("not_found", "No such upload")

    def _options(self) -> Response:
        headers = {
            "Tus-Version": "1.0.0",
            "Tus-Extension": "creation,creation-with-upload,termination",
            "Tus-Max-Size": str(max((route.max_size for route in self._routes.values()), default=0)),
        }

        return Response(status_code=204, headers=headers)

    def _route(self, name: str | None) -> _Resolved:
        return self._routes.get(name or "") or _fail("unknown_route", "No upload route with that name")

    async def _load(self, request: Request, id: str) -> _Loaded:
        """Steps shared by every request for an existing upload."""
        row = await self._state.get(id) if UUID.fullmatch(id) else None

        if row is None:
            _fail("not_found", "No such upload")

        route = self._route(row.route)
        input = _parse_input(route, row.input)

        if await _authorize(route, request, input) != row.owner:
            _fail("forbidden", "You can't use this upload")

        if row.status == "failed":
            if row.failure_reason == "type_not_allowed":
                _fail("type_not_allowed", "This file type is not allowed")

            _fail("expired", "This upload has ended")

        return _Loaded(row, route, _to_upload(row, input))

    @asynccontextmanager
    async def _lock(self, loaded: _Loaded, *, yields: bool) -> AsyncIterator[tuple[_Loaded, str, asyncio.Future[None]]]:
        token = str(uuid.uuid4())
        row = await self._state.lock(loaded.row.id, token)

        if row is None:
            await self._state.request_release(loaded.row.id)
            _locked()

        async with self._hold(row, token, yields=yields) as lost:
            yield _Loaded(row, loaded.route, loaded.upload), token, lost

    @asynccontextmanager
    async def _hold(self, row: Row, token: str, *, yields: bool) -> AsyncIterator[asyncio.Future[None]]:
        """Renews a lock until the block ends. The future resolves when the holder must stop."""
        lost: asyncio.Future[None] = asyncio.get_running_loop().create_future()

        async def renew() -> None:
            while not lost.done():
                await asyncio.sleep(RENEW_SECONDS)

                try:
                    release_requested = await self._state.renew(row.id, token)
                except Exception:
                    # Not fatal: every write checks the token again.
                    log.exception("could not renew a lock")
                    continue

                if release_requested is None or (release_requested and yields):
                    lost.set_result(None)

        timer = asyncio.create_task(renew())

        try:
            yield lost
        finally:
            timer.cancel()
            await _logged("could not release a lock", self._state.unlock(row.id, token))

    @contextmanager
    def _slot(self) -> Iterator[None]:
        if self._active >= self._max_concurrent:
            _fail("busy", "Too many uploads right now")

        self._active += 1

        try:
            yield
        finally:
            self._active -= 1

    async def _receive(
        self, loaded: _Loaded, token: str, body: AsyncIterator[bytes], lost: asyncio.Future[None]
    ) -> int:
        """Stores a request body part by part. Returns the new offset."""
        row = loaded.row
        offset = row.stored_bytes
        buffer = bytearray(min(PART_SIZE, row.size - offset))
        filled = 0
        clock = asyncio.get_running_loop().time
        awaited, deadline = 0, 0.0

        async def store_part() -> None:
            nonlocal offset, filled, awaited

            if lost.done():
                _locked()

            if offset == 0 and not type_allowed(buffer, row.content_type, loaded.route.types):
                _fail("type_not_allowed", "This file type is not allowed")

            number = offset // PART_SIZE + 1
            del buffer[filled:]  # Only the last part of a file is shorter.
            # A part that reached the store after the lock was released could replace what the next request sent.
            storing = self._store.put_part(row.key, row.multipart_id, number, buffer)
            etag = await _unless(lost, storing, patience=LATE_SECONDS)
            offset += filled
            filled = 0

            if not await self._state.save_part(row.id, token, offset, number, etag):
                _locked()

            awaited = 0  # Only the client's time counts, so it starts again.

        while True:
            if awaited <= 0:
                awaited, deadline = SLOW_BYTES, clock() + SLOW_SECONDS

            try:
                data = memoryview(await _unless(lost, anext(body), deadline - clock()))
            except StopAsyncIteration:
                break
            except (ClientDisconnect, TimeoutError):
                _fail("storage_failed", "The connection dropped or was too slow")

            awaited -= len(data)

            while data:
                if offset + filled == row.size:
                    _fail("too_large", "The chunk runs past Upload-Length")

                target = min(PART_SIZE, row.size - offset)
                taken = data[: target - filled]
                buffer[filled : filled + len(taken)] = taken
                filled += len(taken)
                data = data[len(taken) :]

                if filled == target and offset + filled < row.size:
                    await store_part()

        # The last part waits until here, so that a body which runs past the end doesn't complete the file.
        if filled and offset + filled == row.size:
            await store_part()

        if filled and offset == row.stored_bytes:
            _fail("chunk_too_small", "Chunks must be a multiple of 8 MB")

        return offset

    async def _store_chunk(self, loaded: _Loaded, offset: int, body: AsyncIterator[bytes]) -> int:
        async with self._lock(loaded, yields=True) as (locked, token, lost):
            if locked.row.stored_bytes != offset:
                _fail("offset_mismatch", "The chunk starts at the wrong byte")

            try:
                return await self._receive(locked, token, body, lost)
            except LongshoreError as error:
                if error.code == "type_not_allowed":
                    await self._fail_upload(locked, token, "type_not_allowed")

                raise

    async def _fail_upload(self, loaded: _Loaded, token: str, reason: Reason) -> None:
        row = loaded.row
        with _hook("on_failed"):
            await loaded.route.hooks.on_failed(loaded.upload, reason)

        if not await self._state.mark_failed(row.id, token, reason):
            _locked()

        await _logged("could not abort a multipart upload", self._store.abort(row.key, row.multipart_id))

        if reason == "cancelled" and row.stored_bytes == row.size:
            await _logged("could not delete an object", self._store.delete(row.key))

    async def _expire_without_hook(self, row: Row, token: str, older_than: float) -> bool:
        """Ends an upload that didn't change for that many seconds, without calling a hook.

        A file that arrived stays in the store.
        """
        complete = row.stored_bytes == row.size

        if complete:
            await self._store.complete(row.key, row.multipart_id, json.loads(row.parts))

        if not await self._state.mark_expired(row.id, token, older_than):
            return False

        if not complete:
            await _logged("could not abort a multipart upload", self._store.abort(row.key, row.multipart_id))

        return True

    async def _finish_upload(self, loaded: _Loaded, token: str, *, cleaning: bool = False) -> str:
        """Returns the result of ``on_stored`` as JSON."""
        row = loaded.row
        await self._store.complete(row.key, row.multipart_id, json.loads(row.parts))
        size = await self._store.size(row.key)

        if size != row.size:
            if size is not None:
                problem = f"object {row.key} has {size} bytes instead of {row.size}"

                # A shared disk can show an old size for a moment, so clients try again. By the time of cleanup it is final.
                if not cleaning:
                    raise RuntimeError(problem)

                log.error("upload %s is damaged: %s", row.id, problem)

            await self._fail_upload(loaded, token, "expired")
            _fail("expired", "This upload has ended")

        with _hook("on_stored"):
            value = await loaded.route.hooks.on_stored(loaded.upload)
            result = loaded.route.output.dump_json(value, by_alias=True).decode()

        if not await self._state.mark_stored(row.id, token, result):
            _locked()

        return result

    def _check_length(self, request: Request, offset: int, size: int) -> None:
        """Checks a chunk's declared length before reading any of it."""
        header = request.headers.get("content-length")

        if header is None:
            return

        length = _parse_integer(header, "Content-Length")

        if offset + length > size:
            _fail("too_large", "The chunk runs past Upload-Length")

        if 0 < length < PART_SIZE and offset + length < size:
            _fail("chunk_too_small", "Chunks must be a multiple of 8 MB")

    async def _create(self, request: Request, root: str) -> Response:
        metadata = _parse_metadata(request.headers.get("upload-metadata", ""))
        route = self._route(metadata.get("route"))
        size = _parse_integer(request.headers.get("upload-length"), "Upload-Length")

        if size == 0:
            _fail("invalid_input", "The file is empty")

        if size > route.max_size:
            _fail("too_large", "The file is too large")

        content_type = _normalize_type(metadata.get("filetype", ""))

        if content_type not in route.types:
            _fail("type_not_allowed", "This file type is not allowed")

        raw_input = metadata.get("input", "{}")

        try:
            pydantic_core.from_json(raw_input, allow_inf_nan=False)
        except ValueError:
            _fail("invalid_input", "The input is not valid JSON")

        input = _parse_input(route, raw_input)
        owner = await _authorize(route, request, input)

        has_body = request.headers.get("content-type") == CHUNK_TYPE and not _is_empty(request)

        if has_body:
            self._check_length(request, 0, size)

        async def start() -> Response:
            id = str(uuid.uuid4())
            key = f"uploads/{route.name}/{id}"
            multipart_id = await self._store.create(key, content_type)
            row = Row(
                id=id,
                route=route.name,
                key=key,
                owner=owner,
                input=raw_input,
                file_name=metadata.get("filename"),
                content_type=content_type,
                size=size,
                stored_bytes=0,
                multipart_id=multipart_id,
                parts="[]",
                status="uploading",
                result=None,
                failure_reason=None,
            )
            loaded = _Loaded(row, route, _to_upload(row, input))

            try:
                await self._state.insert(row)
            except Exception as error:
                await _logged("could not abort a multipart upload", self._store.abort(key, multipart_id))

                # SQLSTATE class 22 means the database can't store a value, and a retry won't change that.
                if str(getattr(error, "sqlstate", "")).startswith("22"):
                    _fail("invalid_input", "The input can't be stored")

                raise

            try:
                with _hook("on_start"):
                    await route.hooks.on_start(loaded.upload)
            except LongshoreError:
                await _logged("could not abort a multipart upload", self._store.abort(key, multipart_id))
                await self._state.delete(id)

                raise

            offset = 0

            if has_body:
                try:
                    offset = await self._store_chunk(loaded, 0, request.stream())
                except Exception as error:
                    if isinstance(error, LongshoreError) and error.code == "type_not_allowed":
                        raise

                    if not isinstance(error, LongshoreError):
                        log.exception("could not store a first chunk")

                    saved = await self._state.get(id)
                    offset = saved.stored_bytes if saved else 0

            return Response(status_code=201, headers={"Location": f"{root}/{id}", "Upload-Offset": str(offset)})

        if not has_body:
            return await start()

        with self._slot():
            return await start()

    async def _patch(self, request: Request, id: str) -> Response:
        loaded = await self._load(request, id)

        if request.headers.get("content-type") != CHUNK_TYPE:
            _fail("type_not_allowed", f"Content-Type must be {CHUNK_TYPE}")

        offset = _parse_integer(request.headers.get("upload-offset"), "Upload-Offset")

        if offset != loaded.row.stored_bytes:
            _fail("offset_mismatch", "The chunk starts at the wrong byte")

        self._check_length(request, offset, loaded.row.size)

        if offset < loaded.row.size and not _is_empty(request):
            with self._slot():
                offset = await self._store_chunk(loaded, offset, request.stream())

        return Response(status_code=204, headers={"Upload-Offset": str(offset)})

    async def _head(self, request: Request, id: str) -> Response:
        row = (await self._load(request, id)).row
        metadata = {"route": row.route, "filetype": row.content_type, "input": row.input, "filename": row.file_name}
        headers = {
            "Upload-Offset": str(row.stored_bytes),
            "Upload-Length": str(row.size),
            "Upload-Metadata": ",".join(
                f"{key} {base64.b64encode(value.encode()).decode()}"
                for key, value in metadata.items()
                if value is not None
            ),
            "Cache-Control": "no-store",
        }

        return Response(headers=headers)

    async def _cancel(self, request: Request, id: str) -> Response:
        loaded = await self._load(request, id)

        if loaded.row.status == "stored":
            _fail("forbidden", "This upload is already finished")

        async with self._lock(loaded, yields=False) as (locked, token, _):
            await self._fail_upload(locked, token, "cancelled")

        return Response(status_code=204)

    async def _finish(self, request: Request, id: str) -> Response:
        loaded = await self._load(request, id)
        row = loaded.row

        if row.status == "stored":
            result = row.result or "null"
        elif row.stored_bytes < row.size:
            _fail("incomplete", "Some bytes have not arrived yet")
        else:
            async with self._lock(loaded, yields=False) as (locked, token, _):
                result = await self._finish_upload(locked, token)

        return Response(f'{{"uploadId":"{row.id}","data":{result}}}', media_type="application/json")
