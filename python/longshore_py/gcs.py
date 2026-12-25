import asyncio
import io
import re
from typing import Any
from urllib.parse import quote

import aiohttp
import google.auth
from google.auth.credentials import Credentials, with_scopes_if_required
from google.auth.transport.requests import Request

from .store import Part

_SCOPES = ["https://www.googleapis.com/auth/devstorage.read_write"]


class _GcsError(Exception):
    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"Google Cloud Storage answered {status}: {body}")
        self.status = status
        self.body = body


class GcsStore:
    """Stores files in Google Cloud Storage. Without ``credentials``, it finds the ones of the environment."""

    def __init__(
        self, *, bucket: str, credentials: Credentials | None = None, endpoint: str = "https://storage.googleapis.com"
    ) -> None:
        self._url = f"{endpoint.rstrip('/')}/{bucket}"
        self._credentials = credentials

        if credentials:
            self._credentials = with_scopes_if_required(credentials, _SCOPES)  # type: ignore[no-untyped-call]

        self._opening = asyncio.Lock()
        self._session: aiohttp.ClientSession | None = None

    async def close(self) -> None:
        """Closes the connections to Google Cloud Storage. Call it when the app shuts down."""
        async with self._opening:
            if self._session is not None:
                await self._session.close()
                self._session = None

    async def _send(self, method: str, path: str, content_type: str | None = None, body: Any = None) -> tuple[Any, str]:
        """Sends a request, up to three times if Google is briefly unavailable. Every step can safely run twice."""
        for wait in (0.5, 1):
            try:
                return await self._send_once(method, path, content_type, body)
            except aiohttp.ClientConnectionError:
                pass
            except _GcsError as error:
                if error.status not in (408, 429) and error.status < 500:
                    raise

            await asyncio.sleep(wait)

        return await self._send_once(method, path, content_type, body)

    async def _send_once(self, method: str, path: str, content_type: str | None, body: Any) -> tuple[Any, str]:
        """Sends one request to the XML API, the only one with multipart uploads. Returns its headers and body."""
        async with self._opening:
            # google-auth blocks while it looks for credentials and gets a token.
            if self._credentials is None:
                self._credentials, _ = await asyncio.to_thread(google.auth.default, scopes=_SCOPES)

            if not self._credentials.valid:
                await asyncio.to_thread(self._credentials.refresh, Request())

            if self._session is None:
                self._session = aiohttp.ClientSession()

        headers = {"Authorization": f"Bearer {self._credentials.token}"}

        if content_type:
            headers["Content-Type"] = content_type

        data = io.BytesIO(body) if isinstance(body, bytearray) else body
        async with self._session.request(method, f"{self._url}/{path}", data=data, headers=headers) as reply:
            text = await reply.text()

            if not reply.ok:
                raise _GcsError(reply.status, text)

            return reply.headers, text

    async def create(self, key: str, content_type: str) -> str:
        """Starts a multipart upload and returns its ID."""
        _, text = await self._send("POST", f"{key}?uploads", content_type)
        found = re.search(r"<UploadId>([^<]+)<", text)

        if not found:
            raise RuntimeError("Google Cloud Storage returned no upload ID")

        return found[1]

    async def put_part(self, key: str, multipart_id: str, number: int, body: bytearray) -> str:
        """Stores one part and returns its ETag. The same number again replaces the part."""
        path = f"{key}?partNumber={number}&uploadId={quote(multipart_id, safe='')}"
        headers, _ = await self._send("PUT", path, "application/octet-stream", body)

        return str(headers["ETag"])

    async def complete(self, key: str, multipart_id: str, parts: list[Part]) -> None:
        """Makes the object visible. Succeeds if the multipart upload no longer exists."""
        listed = (f"<Part><PartNumber>{p['number']}</PartNumber><ETag>{p['etag']}</ETag></Part>" for p in parts)
        body = f"<CompleteMultipartUpload>{''.join(listed)}</CompleteMultipartUpload>"

        try:
            await self._send("POST", f"{key}?uploadId={quote(multipart_id, safe='')}", "application/xml", body)
        except _GcsError as error:
            _ignore(error, "NoSuchUpload")

    async def size(self, key: str) -> int | None:
        """Size of the finished object, or None if there is none."""
        try:
            headers, _ = await self._send("HEAD", key)
        except _GcsError as error:
            if error.status != 404:
                raise

            return None

        return int(headers["x-goog-stored-content-length"])

    async def abort(self, key: str, multipart_id: str) -> None:
        """Drops an unfinished multipart upload. Succeeds if it no longer exists."""
        try:
            await self._send("DELETE", f"{key}?uploadId={quote(multipart_id, safe='')}")
        except _GcsError as error:
            _ignore(error, "NoSuchUpload")

    async def delete(self, key: str) -> None:
        """Deletes a finished object. Succeeds if there is none."""
        try:
            await self._send("DELETE", key)
        except _GcsError as error:
            _ignore(error, "NoSuchKey")


def _ignore(error: _GcsError, code: str) -> None:
    if f"<Code>{code}</Code>" not in error.body:
        raise error
