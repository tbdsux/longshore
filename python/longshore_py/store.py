from typing import Protocol, TypedDict

PART_SIZE = 8 * 1024 * 1024
"""Every part of a file has this many bytes, except the last."""


class Part(TypedDict):
    """One stored part of a file."""

    number: int
    etag: str


class Store(Protocol):
    """Where file bytes go."""

    async def create(self, key: str, content_type: str) -> str:
        """Starts a multipart upload and returns its ID."""
        ...

    async def put_part(self, key: str, multipart_id: str, number: int, body: bytearray) -> str:
        """Stores one part and returns its ETag. The same number again replaces the part.

        ``body`` is reused for the next part, so don't keep it.
        """
        ...

    async def complete(self, key: str, multipart_id: str, parts: list[Part]) -> None:
        """Makes the object visible. Must succeed if the multipart upload no longer exists."""
        ...

    async def size(self, key: str) -> int | None:
        """Size of the finished object, or None if there is none."""
        ...

    async def abort(self, key: str, multipart_id: str) -> None:
        """Drops an unfinished multipart upload. Must succeed if it no longer exists."""
        ...

    async def delete(self, key: str) -> None:
        """Deletes a finished object. Must succeed if there is none."""
        ...
