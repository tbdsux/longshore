import type { ContainerClient, RestError } from "@azure/storage-blob";
import type { Store } from "./store.ts";

/** Stores files in an Azure Blob Storage container. */
export function azure(container: ContainerClient): Store {
  const blob = (key: string) => container.getBlockBlobClient(key);
  // Keeps a finished file as it is when an upload is completed again or aborted too late.
  const conditions = { ifNoneMatch: "*" };
  const ignore = (...codes: string[]) => (error: unknown) => {
    if (!codes.includes((error as RestError & { details?: { errorCode?: string } }).details?.errorCode ?? "")) throw error;
  };

  return {
    // Azure has nothing to start, but needs the content type at the end. The ID carries it there.
    async create(_key, contentType) {
      return contentType;
    },
    async putPart(key, _multipartId, number, body, signal) {
      const id = String(number).padStart(5, "0");
      await blob(key).stageBlock(btoa(id), body, body.length, { abortSignal: signal });

      return id;
    },
    async complete(key, multipartId, parts) {
      await blob(key)
        .commitBlockList(parts.map(({ etag }) => btoa(etag)), { conditions, blobHTTPHeaders: { blobContentType: multipartId } })
        .catch(ignore("BlobAlreadyExists", "InvalidBlockList"));
    },
    async size(key) {
      const properties = await blob(key).getProperties().catch(ignore("BlobNotFound"));

      return properties ? properties.contentLength! : null;
    },
    async abort(key) {
      // Only a commit drops uncommitted blocks before their week is over. It leaves an empty file, which goes next.
      await blob(key).commitBlockList([], { conditions }).then(() => blob(key).delete()).catch(ignore("BlobAlreadyExists"));
    },
    async delete(key) {
      await blob(key).deleteIfExists();
    },
  };
}
