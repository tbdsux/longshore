from dataclasses import dataclass
from typing import ClassVar, Generic, Literal, TypeVar

from starlette.requests import Request

InputT = TypeVar("InputT")
OutputT = TypeVar("OutputT")

Reason = Literal["cancelled", "type_not_allowed", "expired"]


@dataclass(frozen=True)
class File:
    name: str | None
    type: str
    size: int


@dataclass(frozen=True)
class Upload(Generic[InputT]):
    id: str
    key: str
    owner: str
    input: InputT
    file: File


class Route(Generic[InputT, OutputT]):
    """One kind of upload. Use ``None`` as the input type of a route that takes no input."""

    public: ClassVar[bool] = False
    """Set to True instead of writing ``authorize`` to let anyone upload."""

    async def authorize(self, request: Request, input: InputT) -> str:
        """Runs on every request for the upload. Returns the owner, or raises to reject."""
        raise NotImplementedError

    async def on_start(self, upload: Upload[InputT]) -> None:
        """Runs once, before any bytes are stored."""

    async def on_stored(self, upload: Upload[InputT]) -> OutputT:
        """Runs at least once, after the stored file is verified. The client receives what it returns."""
        raise NotImplementedError

    async def on_failed(self, upload: Upload[InputT], reason: Reason) -> None:
        """Runs at least once when an upload is cancelled, rejected or expired."""
