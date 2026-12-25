from azure.core import MatchConditions
from azure.core.exceptions import HttpResponseError
from azure.storage.blob import BlobBlock, ContentSettings
from azure.storage.blob.aio import ContainerClient

from .store import Part


class AzureStore:
    """Stores files in an Azure Blob Storage container. Close the client yourself when the app shuts down."""

    def __init__(self, container: ContainerClient) -> None:
        self._container = container

    async def create(self, key: str, content_type: str) -> str:
        """Returns the content type. Azure has nothing to start, but needs the content type at the end."""
        return content_type

    async def put_part(self, key: str, multipart_id: str, number: int, body: bytearray) -> str:
        """Stores one block and returns its ID. The same number again replaces the block."""
        id = f"{number:05}"
        await self._container.get_blob_client(key).stage_block(id, bytes(body))

        return id

    async def complete(self, key: str, multipart_id: str, parts: list[Part]) -> None:
        """Makes the blob visible. Succeeds if it already is, or if the blocks no longer exist."""
        try:
            await self._commit(key, [BlobBlock(part["etag"]) for part in parts], multipart_id)
        except HttpResponseError as error:
            _ignore(error, "BlobAlreadyExists", "InvalidBlockList")

    async def size(self, key: str) -> int | None:
        """Size of the finished blob, or None if there is none."""
        try:
            return (await self._container.get_blob_client(key).get_blob_properties()).size
        except HttpResponseError as error:
            _ignore(error, "BlobNotFound")

            return None

    async def abort(self, key: str, multipart_id: str) -> None:
        """Drops the blocks of an unfinished blob. Succeeds if there are none."""
        try:
            # Only a commit drops uncommitted blocks before their week is over. It leaves an empty file, which goes next.
            await self._commit(key, [], multipart_id)
        except HttpResponseError as error:
            _ignore(error, "BlobAlreadyExists")
        else:
            await self.delete(key)

    async def delete(self, key: str) -> None:
        """Deletes a finished blob. Succeeds if there is none."""
        try:
            await self._container.get_blob_client(key).delete_blob()
        except HttpResponseError as error:
            _ignore(error, "BlobNotFound")

    async def _commit(self, key: str, blocks: list[BlobBlock], content_type: str) -> None:
        """Keeps a finished blob as it is, so completing twice or aborting too late changes nothing."""
        await self._container.get_blob_client(key).commit_block_list(
            blocks,
            content_settings=ContentSettings(content_type=content_type),
            match_condition=MatchConditions.IfMissing,
        )


def _ignore(error: HttpResponseError, *codes: str) -> None:
    if getattr(error, "error_code", None) not in codes:
        raise error
