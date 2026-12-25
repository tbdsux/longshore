from typing import Any, Protocol

from ._spec import REDIS_SCRIPT
from .state import State

_UNFINISHED = "{longshore}:unfinished"


class Client(Protocol):
    """The one method Longshore uses of a ``redis.asyncio.Redis``. The ``valkey`` package has it too."""

    def eval(self, script: str, numkeys: int, *keys_and_args: Any) -> Any: ...


def _key(id: str) -> str:
    return f"{{longshore}}:upload:{id}"


class RedisState(State):
    """Keeps upload state and locks in Redis or Valkey."""

    def __init__(self, client: Client) -> None:
        self._client = client

    async def _script(self, keys: list[str], *args: Any) -> list[Any] | None:
        # Only the file name can be missing. It comes last, and the script expects one value less then.
        given = [arg for arg in args if arg is not None]
        row = await self._client.eval(REDIS_SCRIPT, len(keys), *keys, *given)

        # What strings arrive as depends on the client's decode_responses.
        return None if row is None else [value.decode() if isinstance(value, bytes) else value for value in row]

    async def _run(self, name: str, *args: Any) -> list[Any] | None:
        if name != "lock_stale":
            return await self._script([_key(args[0]), _UNFINISHED], name, *args)

        # Redis does nothing else while a script runs, so each run only looks at some of the uploads.
        after = args[1]

        while ids := await self._script([_UNFINISHED], "unfinished", after):
            if row := await self._script([_key(id) for id in ids], name, *args):
                return row

            after = ids[-1]

        return None
