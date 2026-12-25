from collections.abc import Callable, Sequence
from typing import Any, Protocol

from ._spec import MYSQL_QUERIES, positional
from .state import State

# Too long, not valid JSON, and JSON in a wrong character set.
_REFUSED = {1406, 3140, 3141}


class Pool(Protocol):
    """The one method Longshore uses of an ``aiomysql.Pool``. ``asyncmy`` has it too."""

    def acquire(self) -> Any: ...


class _RefusedValue(Exception):
    """MySQL can't store a value. Its drivers don't tell the SQLSTATE, which the server looks for."""

    sqlstate = "22000"


class MysqlState(State):
    """Keeps upload state and locks in the ``longshore_uploads`` table of MySQL 8.

    ``pool`` can be a function that returns the pool, for a pool that is only created when the app starts.
    """

    def __init__(self, pool: Pool | Callable[[], Pool]) -> None:
        self._pool = pool

    async def _run(self, name: str, *args: Any) -> Sequence[Any] | None:
        pool = self._pool() if callable(self._pool) else self._pool

        async with pool.acquire() as connection, connection.cursor() as cursor:
            row = await self._query(cursor, name, args)
            # Pools don't commit by themselves unless they are told to.
            await connection.commit()

        return row

    async def _query(self, cursor: Any, name: str, args: Sequence[Any]) -> Sequence[Any] | None:
        change = MYSQL_QUERIES.get(name)
        read = MYSQL_QUERIES.get(f"{name}_row")

        if change:
            try:
                await cursor.execute(*positional(change, args, "%s"))
            except Exception as error:
                if error.args and error.args[0] in _REFUSED:
                    raise _RefusedValue(*error.args) from error

                raise

            if not cursor.rowcount:
                return None

        if not read:
            return ()

        await cursor.execute(*positional(read, args, "%s"))
        row = await cursor.fetchone()

        # A pool can be set up to return dicts.
        return tuple(row.values()) if isinstance(row, dict) else row
