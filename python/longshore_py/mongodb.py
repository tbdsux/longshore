import re
from collections.abc import Sequence
from typing import Any, Protocol

from ._spec import MONGODB_OPERATIONS
from .state import State


class Database(Protocol):
    """The one method Longshore uses of an ``AsyncDatabase`` of ``pymongo``."""

    def __getitem__(self, name: str, /) -> Any: ...


def _fill(template: Any, args: Sequence[Any]) -> Any:
    """Puts the arguments in the place of "$1", "$2" and so on."""
    if isinstance(template, str):
        return args[int(template[1]) - 1] if re.fullmatch(r"\$\d", template) else template

    if isinstance(template, list):
        return [_fill(item, args) for item in template]

    if isinstance(template, dict):
        return {key: _fill(value, args) for key, value in template.items()}

    return template


class MongodbState(State):
    """Keeps upload state and locks in the ``longshore_uploads`` collection of MongoDB."""

    def __init__(self, database: Database) -> None:
        self._uploads = database["longshore_uploads"]

    async def _run(self, name: str, *args: Any) -> Sequence[Any] | None:
        operation = MONGODB_OPERATIONS[name]
        filter = _fill(operation["filter"], args)

        if "delete" in operation:
            document = await self._uploads.find_one_and_delete(filter)
        elif "update" in operation:
            update = _fill(operation["update"], args)
            options = {"sort": operation.get("sort"), "upsert": operation.get("upsert", False)}
            document = await self._uploads.find_one_and_update(filter, update, **options)
        else:
            document = await self._uploads.find_one(filter)

        return None if document is None else [document[column] for column in operation.get("columns", [])]
