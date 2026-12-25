import json
from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class Row:
    """An upload, in the column order that spec/queries.sql returns."""

    id: str
    route: str
    key: str
    owner: str
    input: str  # JSON
    file_name: str | None
    content_type: str
    size: int
    stored_bytes: int
    multipart_id: str
    parts: str  # JSON
    status: str
    result: str | None  # JSON
    failure_reason: str | None


class State(ABC):
    """Upload progress and locks: ``PostgresState``, ``MysqlState``, ``SqliteState``, ``MongodbState`` or ``RedisState``."""

    @abstractmethod
    async def _run(self, name: str, *args: Any) -> Sequence[Any] | None:
        """Runs a query of spec/queries.sql, or what stands for it. Returns its row, or None if there is none."""

    async def _upload(self, name: str, *args: Any) -> Row | None:
        row = await self._run(name, *args)

        if not row:
            return None

        columns = list(row)
        # Redis has no integers, and MongoDB can have floats.
        columns[7:9] = map(int, columns[7:9])

        return Row(*columns)

    async def _changed(self, name: str, *args: Any) -> bool:
        return await self._run(name, *args) is not None

    async def insert(self, row: Row) -> None:
        await self._run(
            "insert",
            row.id,
            row.route,
            row.key,
            row.owner,
            row.input,
            row.content_type,
            row.size,
            row.multipart_id,
            row.file_name,
        )

    async def get(self, id: str) -> Row | None:
        return await self._upload("get", id)

    async def delete(self, id: str) -> None:
        await self._run("delete", id)

    async def lock(self, id: str, token: str) -> Row | None:
        return await self._upload("lock", id, token)

    async def lock_stale(self, token: str, after: str, older_than: float) -> Row | None:
        return await self._upload("lock_stale", token, after, older_than)

    async def request_release(self, id: str) -> None:
        await self._run("request_release", id)

    async def renew(self, id: str, token: str) -> bool | None:
        """Returns whether a release was requested, or None if the lock was lost."""
        row = await self._run("renew", id, token)

        return bool(row[0]) if row else None

    # These four return False if the lock was lost.

    async def save_part(self, id: str, token: str, stored_bytes: int, number: int, etag: str) -> bool:
        return await self._changed("save_part", id, token, stored_bytes, json.dumps([{"number": number, "etag": etag}]))

    async def mark_stored(self, id: str, token: str, result: str) -> bool:
        return await self._changed("mark_stored", id, token, result)

    async def mark_failed(self, id: str, token: str, reason: str) -> bool:
        return await self._changed("mark_failed", id, token, reason)

    async def mark_expired(self, id: str, token: str, older_than: float) -> bool:
        """Fails an upload with ``expired``. Also returns False if it changed in the last ``older_than`` seconds."""
        return await self._changed("mark_expired", id, token, older_than)

    async def unlock(self, id: str, token: str) -> None:
        await self._run("unlock", id, token)
