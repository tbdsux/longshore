from collections.abc import Callable
from typing import Any, Protocol

from ._spec import QUERIES
from .state import State


class Pool(Protocol):
    """The one method Longshore uses of an ``asyncpg.Pool``."""

    async def fetchrow(self, query: str, *args: Any) -> Any: ...


class PostgresState(State):
    """Keeps upload state and locks in the ``longshore_uploads`` table.

    ``pool`` can be a function that returns the pool, for a pool that is only created when the app starts.
    """

    def __init__(self, pool: Pool | Callable[[], Pool]) -> None:
        self._pool = pool

    async def _run(self, name: str, *args: Any) -> Any:
        pool = self._pool() if callable(self._pool) else self._pool

        return await pool.fetchrow(QUERIES[name], *args)
