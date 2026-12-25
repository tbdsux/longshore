/** Every part of a file has this many bytes, except the last. */
export const PART_SIZE = 8 * 1024 * 1024;

export interface Part {
  number: number;
  etag: string;
}

/** Where file bytes go. */
export interface Store {
  /** Starts a multipart upload and returns its ID. */
  create(key: string, contentType: string): Promise<string>;
  /**
   * Stores one part and returns its ETag. The same number again replaces the part. The signal fires if this takes too long
   * after another request asked for the upload.
   */
  putPart(key: string, multipartId: string, number: number, body: Uint8Array, signal: AbortSignal): Promise<string>;
  /** Makes the object visible. Must succeed if the multipart upload no longer exists. */
  complete(key: string, multipartId: string, parts: Part[]): Promise<void>;
  /** Size of the finished object, or null if there is none. */
  size(key: string): Promise<number | null>;
  /** Drops an unfinished multipart upload. Must succeed if it no longer exists. */
  abort(key: string, multipartId: string): Promise<void>;
  /** Deletes a finished object. Must succeed if there is none. */
  delete(key: string): Promise<void>;
}

export interface NewUpload {
  id: string;
  route: string;
  key: string;
  owner: string;
  input: unknown;
  fileName: string | null;
  contentType: string;
  size: number;
  multipartId: string;
}

export interface UploadRow extends NewUpload {
  storedBytes: number;
  parts: Part[];
  status: "uploading" | "stored" | "failed";
  result: unknown;
  failureReason: string | null;
}

/** Upload progress and locks. Every method is one atomic step; see spec/queries.sql. */
export interface State {
  insert(upload: NewUpload): Promise<void>;
  get(id: string): Promise<UploadRow | undefined>;
  delete(id: string): Promise<void>;
  lock(id: string, token: string): Promise<UploadRow | undefined>;
  lockStale(token: string, afterId: string, olderThanSeconds: number): Promise<UploadRow | undefined>;
  requestRelease(id: string): Promise<void>;
  /** Returns whether a release was requested, or undefined if the lock was lost. */
  renew(id: string, token: string): Promise<boolean | undefined>;
  /** These four return false if the lock was lost. */
  savePart(id: string, token: string, storedBytes: number, part: Part): Promise<boolean>;
  markStored(id: string, token: string, result: unknown): Promise<boolean>;
  markFailed(id: string, token: string, reason: string): Promise<boolean>;
  /** Fails an upload with `expired`. Also returns false, and changes nothing, if it changed in the last `olderThanSeconds`. */
  markExpired(id: string, token: string, olderThanSeconds: number): Promise<boolean>;
  unlock(id: string, token: string): Promise<void>;
}
