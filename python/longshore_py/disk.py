import asyncio
import contextlib
import os
from pathlib import Path

from .store import PART_SIZE, Part


class DiskStore:
    """Stores files in a directory. With more than one server, it must be on a volume that all of them share."""

    def __init__(self, directory: str | os.PathLike[str]) -> None:
        self._directory = Path(directory)

    async def create(self, key: str, content_type: str) -> str:
        """Creates the unfinished file and returns its name."""
        name = f"{key}.part"

        def create() -> None:
            path = self._directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch(exist_ok=False)

        await asyncio.to_thread(create)

        return name

    async def put_part(self, key: str, multipart_id: str, number: int, body: bytearray) -> str:
        """Writes one part to its place in the unfinished file."""

        def write() -> None:
            with open(self._directory / multipart_id, "r+b") as file:
                file.seek((number - 1) * PART_SIZE)
                file.write(body)
                file.flush()
                os.fsync(file.fileno())

        await asyncio.to_thread(write)

        return ""

    async def complete(self, key: str, multipart_id: str, parts: list[Part]) -> None:
        """Gives the file its final name. Succeeds if it already has it, or if the file no longer exists."""

        def rename() -> None:
            path = self._directory / key
            with contextlib.suppress(FileNotFoundError):
                os.replace(self._directory / multipart_id, path)

            # Makes the new name survive a power cut. Windows can't sync a directory.
            with contextlib.suppress(OSError):
                parent = os.open(path.parent, os.O_RDONLY)

                try:
                    os.fsync(parent)
                finally:
                    os.close(parent)

        await asyncio.to_thread(rename)

    async def size(self, key: str) -> int | None:
        """Size of the finished file, or None if there is none."""
        try:
            return (await asyncio.to_thread(os.stat, self._directory / key)).st_size
        except FileNotFoundError:
            return None

    async def abort(self, key: str, multipart_id: str) -> None:
        """Deletes an unfinished file. Succeeds if there is none."""
        await self.delete(multipart_id)

    async def delete(self, key: str) -> None:
        """Deletes a finished file. Succeeds if there is none."""
        await asyncio.to_thread((self._directory / key).unlink, missing_ok=True)
