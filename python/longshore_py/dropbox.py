import asyncio
import io
import json
import time
from typing import Any

import aiohttp

from .store import PART_SIZE, Part


class _DropboxError(Exception):
    def __init__(self, status: int, retry_after: str, body: str) -> None:
        super().__init__(f"Dropbox answered {status}: {body}")
        self.status = status
        self.retry_after = int(retry_after) if retry_after.isdecimal() else 0
        # Only this status always comes with JSON.
        failure = json.loads(body) if status == 409 else {}
        # Starts with the reason, such as path/not_found/, and ends in a random number of dots.
        self.summary = str(failure.get("error_summary", ""))
        self.correct_offset = failure.get("error", {}).get("correct_offset")

    @property
    def temporary(self) -> bool:
        return self.status in (408, 429) or self.status >= 500 or "too_many_write_operations" in self.summary


class DropboxStore:
    """Stores files in one Dropbox account, the one that ``refresh_token`` belongs to.

    ``endpoint`` replaces both ``https://api.dropboxapi.com`` and ``https://content.dropboxapi.com``, for a proxy or
    tests.
    """

    def __init__(self, *, app_key: str, app_secret: str, refresh_token: str, endpoint: str | None = None) -> None:
        self._api = endpoint or "https://api.dropboxapi.com"
        self._content = endpoint or "https://content.dropboxapi.com"
        self._grant = {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
            "client_id": app_key,
            "client_secret": app_secret,
        }
        self._token = ""
        self._renew_at = 0.0
        self._opening = asyncio.Lock()
        self._session: aiohttp.ClientSession | None = None

    async def close(self) -> None:
        """Closes the connections to Dropbox. Call it when the app shuts down."""
        async with self._opening:
            if self._session is not None:
                await self._session.close()
                self._session = None

    async def _send(self, url: str, headers: dict[str, str], body: Any) -> str:
        """Sends a request, up to three times if Dropbox is briefly unavailable. Every step can safely run twice."""
        for wait in (0.5, 1):
            try:
                return await self._send_once(url, headers, body)
            except aiohttp.ClientConnectionError:
                pass
            except _DropboxError as error:
                if not error.temporary:
                    raise

                # The client tries again too, so a long wait isn't worth holding the lock for.
                wait = min(error.retry_after, 10) or wait

            await asyncio.sleep(wait)

        return await self._send_once(url, headers, body)

    async def _send_once(self, url: str, headers: dict[str, str], body: Any) -> str:
        if self._session is None:
            self._session = aiohttp.ClientSession()

        data = io.BytesIO(body) if isinstance(body, bytearray) else body
        async with self._session.post(url, data=data, headers=headers) as reply:
            text = await reply.text()

            if not reply.ok:
                raise _DropboxError(reply.status, reply.headers.get("Retry-After", ""), text)

            return text

    async def _authorization(self) -> str:
        async with self._opening:
            if time.monotonic() >= self._renew_at:
                reply = json.loads(await self._send(f"{self._api}/oauth2/token", {}, self._grant))
                self._token = reply["access_token"]
                self._renew_at = time.monotonic() + reply["expires_in"] - 300

            return f"Bearer {self._token}"

    async def _call(self, name: str, key: str) -> str:
        headers = {"Authorization": await self._authorization(), "Content-Type": "application/json"}

        return await self._send(f"{self._api}/2/files/{name}", headers, json.dumps({"path": f"/{key}"}))

    async def _upload(self, name: str, arg: dict[str, Any], body: bytes | bytearray = b"") -> str:
        headers = {
            "Authorization": await self._authorization(),
            "Content-Type": "application/octet-stream",
            "Dropbox-API-Arg": json.dumps(arg),
        }

        return await self._send(f"{self._content}/2/files/upload_session/{name}", headers, body)

    async def create(self, key: str, content_type: str) -> str:
        """Starts an upload session and returns its ID."""
        return str(json.loads(await self._upload("start", {}))["session_id"])

    async def put_part(self, key: str, multipart_id: str, number: int, body: bytearray) -> str:
        """Stores one part and returns where it ends. The same number again keeps the first copy."""
        offset = (number - 1) * PART_SIZE
        end = offset + len(body)

        try:
            await self._upload("append_v2", {"cursor": {"session_id": multipart_id, "offset": offset}}, body)
        except _DropboxError as error:
            # Otherwise Dropbox already has this part, but the answer or the saved offset was lost.
            if error.correct_offset != end:
                raise

        # Dropbox needs the size of the file at the end. The ETag of the last part carries it there.
        return str(end)

    async def complete(self, key: str, multipart_id: str, parts: list[Part]) -> None:
        """Makes the file visible. Succeeds if the session no longer exists."""
        cursor = {"session_id": multipart_id, "offset": int(parts[-1]["etag"])}

        try:
            await self._upload("finish", {"cursor": cursor, "commit": {"path": f"/{key}"}})
        except _DropboxError as error:
            _ignore(error, "lookup_failed/not_found", "lookup_failed/closed", "path/conflict")

    async def size(self, key: str) -> int | None:
        """Size of the finished file, or None if there is none."""
        try:
            return int(json.loads(await self._call("get_metadata", key))["size"])
        except _DropboxError as error:
            _ignore(error, "path/not_found")

            return None

    async def abort(self, key: str, multipart_id: str) -> None:
        """Does nothing. Dropbox can't drop a session, which expires after a week."""

    async def delete(self, key: str) -> None:
        """Deletes a finished file. Succeeds if there is none."""
        try:
            await self._call("delete_v2", key)
        except _DropboxError as error:
            _ignore(error, "path_lookup/not_found")


def _ignore(error: _DropboxError, *reasons: str) -> None:
    if not error.summary.startswith(reasons):
        raise error
