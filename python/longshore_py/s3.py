import asyncio
from typing import Any

import aioboto3
from botocore.config import Config
from botocore.exceptions import ClientError

from .store import Part


class S3Store:
    """Stores files in S3. Extra options go to the boto3 S3 client, such as ``endpoint_url`` or ``config``."""

    def __init__(self, *, bucket: str, region: str, config: Config | None = None, **options: Any) -> None:
        self._bucket = bucket
        # Checksum defaults differ between AWS SDKs, and S3 refuses to mix them within one upload.
        defaults = Config(request_checksum_calculation="when_required", max_pool_connections=50)
        self._options = {**options, "region_name": region, "config": defaults.merge(config) if config else defaults}
        self._opening = asyncio.Lock()
        self._client: Any = None

    async def _s3(self) -> Any:
        async with self._opening:
            if self._client is None:
                self._client = await aioboto3.Session().client("s3", **self._options).__aenter__()

        return self._client

    async def close(self) -> None:
        """Closes the connections to S3. Call it when the app shuts down."""
        async with self._opening:
            if self._client is not None:
                await self._client.__aexit__(None, None, None)
                self._client = None

    async def create(self, key: str, content_type: str) -> str:
        """Starts a multipart upload and returns its ID."""
        s3 = await self._s3()
        reply = await s3.create_multipart_upload(Bucket=self._bucket, Key=key, ContentType=content_type)

        return str(reply["UploadId"])

    async def put_part(self, key: str, multipart_id: str, number: int, body: bytearray) -> str:
        """Stores one part and returns its ETag. The same number again replaces the part."""
        s3 = await self._s3()
        reply = await s3.upload_part(Bucket=self._bucket, Key=key, UploadId=multipart_id, PartNumber=number, Body=body)

        return str(reply["ETag"])

    async def complete(self, key: str, multipart_id: str, parts: list[Part]) -> None:
        """Makes the object visible. Succeeds if the multipart upload no longer exists."""
        s3 = await self._s3()
        upload = {"Bucket": self._bucket, "Key": key, "UploadId": multipart_id}
        listed = [{"PartNumber": part["number"], "ETag": part["etag"]} for part in parts]

        try:
            try:
                await s3.complete_multipart_upload(**upload, MultipartUpload={"Parts": listed})
            except ClientError as error:
                _ignore(error, "InvalidPart")
                # A late copy replaced a part. With a KMS key, even the same bytes get another ETag.
                pages = s3.get_paginator("list_parts").paginate(**upload)
                current = [part async for page in pages for part in page.get("Parts", [])]
                listed = [{"PartNumber": part["PartNumber"], "ETag": part["ETag"]} for part in current]
                await s3.complete_multipart_upload(**upload, MultipartUpload={"Parts": listed})
        except ClientError as error:
            _ignore(error, "NoSuchUpload")

    async def size(self, key: str) -> int | None:
        """Size of the finished object, or None if there is none."""
        s3 = await self._s3()

        try:
            return int((await s3.head_object(Bucket=self._bucket, Key=key))["ContentLength"])
        except ClientError as error:
            _ignore(error, "404")

            return None

    async def abort(self, key: str, multipart_id: str) -> None:
        """Drops an unfinished multipart upload. Succeeds if it no longer exists."""
        s3 = await self._s3()

        try:
            await s3.abort_multipart_upload(Bucket=self._bucket, Key=key, UploadId=multipart_id)
        except ClientError as error:
            _ignore(error, "NoSuchUpload")

    async def delete(self, key: str) -> None:
        """Deletes a finished object. Succeeds if there is none."""
        s3 = await self._s3()
        await s3.delete_object(Bucket=self._bucket, Key=key)


def _ignore(error: ClientError, code: str) -> None:
    if error.response["Error"]["Code"] != code:
        raise error
