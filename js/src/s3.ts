import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  type ListPartsCommandOutput,
  S3Client,
  type S3ClientConfig,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import type { Part, Store } from "./store.ts";

/** Stores files in S3. Takes every `S3Client` option as well as the bucket. */
export function s3({ bucket, ...config }: { bucket: string } & S3ClientConfig): Store {
  // Checksum defaults differ between AWS SDKs, and S3 refuses to mix them within one upload.
  const client = new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED", ...config });
  const ignore = (name: string) => (error: unknown) => {
    if ((error as Error).name !== name) throw error;
  };

  const completeWith = (key: string, multipartId: string, parts: Part[]) =>
    client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: multipartId,
        MultipartUpload: { Parts: parts.map(({ number, etag }) => ({ PartNumber: number, ETag: etag })) },
      }),
    );
  const currentParts = async (key: string, multipartId: string) => {
    const parts: Part[] = [];
    let page: ListPartsCommandOutput | undefined;

    // The SDK's paginateListParts never ends, because S3 also sends a marker with the last page.
    do {
      page = await client.send(
        new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: multipartId, PartNumberMarker: page?.NextPartNumberMarker }),
      );
      parts.push(...(page.Parts ?? []).map(({ PartNumber, ETag }) => ({ number: PartNumber!, etag: ETag! })));
    } while (page.IsTruncated);

    return parts;
  };

  return {
    async create(key, contentType) {
      const { UploadId } = await client.send(
        new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
      );

      return UploadId!;
    },
    async putPart(key, multipartId, number, body, signal) {
      const { ETag } = await client.send(
        new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: multipartId, PartNumber: number, Body: body }),
        { abortSignal: signal },
      );

      return ETag!;
    },
    async complete(key, multipartId, parts) {
      await completeWith(key, multipartId, parts)
        .catch(async (error) => {
          ignore("InvalidPart")(error);
          // A late copy replaced a part. With a KMS key, even the same bytes get another ETag.
          await completeWith(key, multipartId, await currentParts(key, multipartId));
        })
        .catch(ignore("NoSuchUpload"));
    },
    async size(key) {
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).catch(ignore("NotFound"));

      return head ? head.ContentLength! : null;
    },
    async abort(key, multipartId) {
      await client
        .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: multipartId }))
        .catch(ignore("NoSuchUpload"));
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}
