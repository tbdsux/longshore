import { GoogleAuth, type GoogleAuthOptions } from "google-auth-library";
import type { Store } from "./store.ts";

interface RequestError {
  status?: number;
  response?: { data?: unknown };
}

/**
 * Stores files in Google Cloud Storage. Takes every `GoogleAuth` option as well as the bucket, and finds the
 * credentials by itself when there are none.
 */
export function gcs({ bucket, endpoint = "https://storage.googleapis.com", ...options }: { bucket: string; endpoint?: string } & GoogleAuthOptions): Store {
  const base = `${endpoint.replace(/\/+$/, "")}/${bucket}`;
  // Every step can safely run twice, also the POST requests that the library doesn't repeat by default.
  const retryConfig = { httpMethodsToRetry: ["HEAD", "POST", "PUT", "DELETE"] };
  const auth = new GoogleAuth({ scopes: "https://www.googleapis.com/auth/devstorage.read_write", ...options });
  // Only the XML API has multipart uploads. A request that hangs would keep the upload locked.
  const send = (method: "HEAD" | "POST" | "PUT" | "DELETE", path: string, request: { data?: string | Uint8Array; headers?: Record<string, string>; signal?: AbortSignal } = {}) =>
    auth.request<string>({ url: `${base}/${path}`, method, responseType: "text", retry: true, retryConfig, timeout: 300_000, ...request });
  const ignore = (code: string) => (error: unknown) => {
    if (!String((error as RequestError).response?.data).includes(`<Code>${code}</Code>`)) throw error;
  };

  return {
    async create(key, contentType) {
      const { data } = await send("POST", `${key}?uploads`, { headers: { "Content-Type": contentType } });
      const id = /<UploadId>([^<]+)</.exec(data)?.[1];

      if (!id) throw new Error("Google Cloud Storage returned no upload ID");

      return id;
    },
    async putPart(key, multipartId, number, body, signal) {
      const { headers } = await send("PUT", `${key}?partNumber=${number}&uploadId=${encodeURIComponent(multipartId)}`, { data: body, signal });

      return headers.get("etag")!;
    },
    async complete(key, multipartId, parts) {
      const list = parts.map(({ number, etag }) => `<Part><PartNumber>${number}</PartNumber><ETag>${etag}</ETag></Part>`);
      await send("POST", `${key}?uploadId=${encodeURIComponent(multipartId)}`, {
        data: `<CompleteMultipartUpload>${list.join("")}</CompleteMultipartUpload>`,
        headers: { "Content-Type": "application/xml" },
      }).catch(ignore("NoSuchUpload"));
    },
    async size(key) {
      const head = await send("HEAD", key).catch((error: RequestError) => {
        if (error.status !== 404) throw error;
      });

      return head ? Number(head.headers.get("x-goog-stored-content-length") ?? NaN) : null;
    },
    async abort(key, multipartId) {
      await send("DELETE", `${key}?uploadId=${encodeURIComponent(multipartId)}`).catch(ignore("NoSuchUpload"));
    },
    async delete(key) {
      await send("DELETE", key).catch(ignore("NoSuchKey"));
    },
  };
}
