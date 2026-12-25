import asyncio
import os
import sqlite3
from contextlib import closing
from typing import Any

from ._spec import SQLITE_QUERIES, positional
from .state import State


class SqliteState(State):
    """Keeps upload state and locks in the ``longshore_uploads`` table of a SQLite file.

    Every process that uses the file must run on the same machine.
    """

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self._path = path

    async def _run(self, name: str, *args: Any) -> Any:
        query, values = positional(SQLITE_QUERIES[name], args, "?")

        def run() -> Any:
            # A connection can't be shared by threads, and opening one is quick. It waits if another one is writing.
            with closing(sqlite3.connect(self._path, timeout=5, isolation_level=None)) as connection:
                # fetchone would leave the query unfinished.
                return connection.execute(query, values).fetchall()

        rows = await asyncio.to_thread(run)

        return rows[0] if rows else None
