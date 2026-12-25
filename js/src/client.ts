import { type ErrorCode, statuses } from "./errors.ts";
import type { UploadTypes } from "./route.ts";

export type { UploadTypes };

const MB = 1024 * 1024;
const PART_SIZE = 8 * MB;
const MAX_FAILURES = 10;
const STALL_MS = 60_000;
const CHUNK_TYPE = "application/offset+octet-stream";

export type UploadStatus = "idle" | "uploading" | "paused" | "finishing" | "done" | "error";
export type ClientErrorCode = ErrorCode | "cancelled" | "network";

export class UploadError extends Error {
  readonly code: ClientErrorCode;
  readonly status: number;
  /** Seconds the server asked to wait. */
  readonly retryAfter: number | undefined;

  constructor(code: ClientErrorCode, message: string, status = 0, retryAfter?: number) {
    super(message);
    this.name = "UploadError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export type RoutesOf<U extends UploadTypes> = NonNullable<U["~types"]>;
/** Makes the input optional for routes that have none. */
export type InputArg<I> = undefined extends I ? [input?: I] : [input: I];

export interface ClientOptions {
  /** Where the server handler is mounted, such as `/api/upload`. */
  endpoint: string;
  /** Extra headers for every request, such as `Authorization`. A function runs before each request. */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Send cookies to another origin. */
  withCredentials?: boolean;
  /** Bytes per request, a multiple of 8 MB. Default 48 MB. */
  chunkSize?: number;
}

export interface UploadState {
  status: UploadStatus;
  /** From 0 to 1. */
  progress: number;
}

export interface UploadHandle<Output> {
  /** What `onStored` returned. Rejects with an `UploadError` if the upload stops for good. */
  readonly result: Promise<Output>;
  readonly state: UploadState;
  pause(): void;
  resume(): void;
  cancel(): void;
}

export interface UploadClient<U extends UploadTypes> {
  upload<K extends keyof RoutesOf<U> & string>(
    route: K,
    file: File,
    ...args: [...InputArg<RoutesOf<U>[K]["input"]>, onChange?: (state: UploadState) => void]
  ): UploadHandle<RoutesOf<U>[K]["output"]>;
}

interface Reply {
  body: any;
  header(name: string): string | null;
}

const stopCodes: ReadonlySet<ClientErrorCode> = new Set([
  "invalid_input", "chunk_too_small", "unauthorized", "forbidden", "unknown_route", "not_found",
  "unsupported_version", "too_large", "type_not_allowed",
]);

function encode(text: string): string {
  let binary = "";

  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);

  return btoa(binary);
}

/** Browsers can block storage, and an upload works without it. */
function storage(action: (store: Storage) => string | null | void): string | undefined {
  try {
    return action(localStorage) ?? undefined;
  } catch {
    return undefined;
  }
}

function toError(status: number, body: any, retryAfter: string | null): UploadError {
  // HEAD has no body, and a proxy may answer with its own page.
  const code: ClientErrorCode =
    body?.error?.code ?? (status === 404 ? "not_found" : (Object.entries(statuses).find(([, s]) => s === status)?.[0] ?? "network"));

  return new UploadError(code, body?.error?.message ?? `Request failed with status ${status}`, status, Number(retryAfter) || undefined);
}

export function createUploadClient<U extends UploadTypes>(options: ClientOptions): UploadClient<U> {
  const { chunkSize = 48 * MB, withCredentials = false } = options;

  if (!(chunkSize > 0) || chunkSize % PART_SIZE !== 0) throw new Error("longshore: chunkSize must be a multiple of 8 MB");

  const endpoint = options.endpoint.replace(/\/+$/, "");
  let limits: Promise<Record<string, { maxSize: number; types: string[] }>> | undefined;

  // XMLHttpRequest, because fetch has no upload progress events.
  async function send(
    method: string,
    path: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    body?: Blob,
    onProgress?: (sent: number) => void,
  ): Promise<Reply> {
    const extra = typeof options.headers === "function" ? await options.headers() : options.headers;
    signal?.throwIfAborted();

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      // A connection can die without an error, so give up when nothing moves.
      let stalled: ReturnType<typeof setTimeout>;
      const moved = () => {
        clearTimeout(stalled);
        stalled = setTimeout(abort, STALL_MS);
      };

      moved();
      xhr.open(method, endpoint + path);
      xhr.withCredentials = withCredentials;

      // Headers ignores case. XMLHttpRequest would send both values if the app has its own "content-type".
      const all = new Headers(extra);

      for (const [name, value] of Object.entries(headers)) all.set(name, value);

      all.forEach((value, name) => xhr.setRequestHeader(name, value));

      if (onProgress) {
        xhr.upload.onprogress = (event) => {
          moved();
          onProgress(event.loaded);
        };
      }

      xhr.onload = () => {
        let json: any;

        try {
          json = JSON.parse(xhr.responseText);
        } catch {}

        if (xhr.status >= 200 && xhr.status < 300) {
          resolve({ body: json, header: (name) => xhr.getResponseHeader(name) });
        } else {
          reject(toError(xhr.status, json, xhr.getResponseHeader("Retry-After")));
        }
      };

      xhr.onerror = () => reject(new UploadError("network", "The connection failed"));
      xhr.onabort = () => reject(signal?.aborted ? signal.reason : new UploadError("network", "The connection stalled"));
      xhr.onloadend = () => {
        clearTimeout(stalled);
        signal?.removeEventListener("abort", abort);
      };

      signal?.addEventListener("abort", abort);
      xhr.send(body);
    });
  }

  const tus = (headers: Record<string, string> = {}) => ({ "Tus-Resumable": "1.0.0", ...headers });

  function offsetOf(reply: Reply): number {
    const offset = reply.header("Upload-Offset") ?? "";

    if (!/^\d+$/.test(offset)) throw new Error("longshore: the Upload-Offset header is hidden or invalid. Expose it in your CORS settings");

    return Number(offset);
  }

  /** Best effort: cleanup expires the upload if this never gets through. */
  async function deleteUpload(id: string) {
    for (let i = 1; i <= 5; i++) {
      try {
        await send("DELETE", `/${id}`, tus());

        return;
      } catch (error) {
        if (!(error instanceof UploadError) || stopCodes.has(error.code) || error.code === "expired") return;

        await new Promise((done) => setTimeout(done, i * 1000));
      }
    }
  }

  function upload(route: string, file: File, input: unknown, onChange?: (state: UploadState) => void): UploadHandle<any> {
    const type = file.type.split(";")[0]!.trim().toLowerCase();
    const inputJson = JSON.stringify(input ?? {});
    const storageKey = `longshore:${JSON.stringify([endpoint, route, inputJson, file.name, file.size, type, file.lastModified])}`;
    let state: UploadState = { status: "uploading", progress: 0 };
    let id = storage((store) => store.getItem(storageKey));
    let fromEarlier = id !== undefined;
    let failures = 0;
    let abort = new AbortController();
    let cancelled = false;
    // Set while paused. The upload waits for it before every attempt.
    let gate: { opened: Promise<void>; open: () => void } | undefined;
    let stop!: (error: UploadError) => void;
    const stopped = new Promise<never>((_, reject) => (stop = reject));

    const update = (changes: Partial<UploadState>) => {
      state = { ...state, ...changes };
      onChange?.(state);
    };

    const report = (sent: number) => update({ progress: Math.min(sent / file.size, 1) });
    const remember = (value: string | undefined) => {
      id = value;
      storage((store) => (value ? store.setItem(storageKey, value) : store.removeItem(storageKey)));
    };

    async function checkFile() {
      limits ??= send("GET", "", {})
        .then(({ body }) => {
          if (!body?.routes) throw new Error("longshore: the endpoint sent no upload limits. Check the endpoint option");

          return body.routes;
        })
        .catch((error) => {
          limits = undefined;

          throw error;
        });
      const limit = (await limits)[route];

      if (!limit) throw new UploadError("unknown_route", "No upload route with that name");

      if (file.size === 0) throw new UploadError("invalid_input", "The file is empty");

      if (file.size > limit.maxSize) throw new UploadError("too_large", "The file is too large");

      if (!limit.types.includes(type)) throw new UploadError("type_not_allowed", "This file type is not allowed");
    }

    async function createUpload(): Promise<number> {
      const metadata = { route, filetype: type, input: inputJson, filename: file.name };
      // No bytes and no abort signal. Otherwise the server could store a file whose ID never got here, and finish it later.
      const reply = await send(
        "POST",
        "",
        tus({
          "Upload-Length": String(file.size),
          "Upload-Metadata": Object.entries(metadata).map(([key, value]) => `${key} ${encode(value)}`).join(","),
        }),
      );
      const location = reply.header("Location");

      if (!location) throw new Error("longshore: the Location header is hidden. Expose it in your CORS settings");

      const created = location.split("/").pop()!;

      if (cancelled) void deleteUpload(created);
      else remember(created);

      fromEarlier = false;

      return offsetOf(reply);
    }

    async function findOffset(): Promise<number | undefined> {
      try {
        const offset = offsetOf(await send("HEAD", `/${id}`, tus(), abort.signal));
        fromEarlier = false;

        return offset;
      } catch (error) {
        // An upload from an earlier visit may have ended or belong to someone else. Start a new one.
        const unusable = ["not_found", "expired", "forbidden", "type_not_allowed"];

        if (!fromEarlier || !(error instanceof UploadError) || !unusable.includes(error.code)) throw error;

        remember(undefined);

        return undefined;
      }
    }

    /** Sends the rest of the file from wherever the server says it stopped, then finishes. */
    async function attempt(signal: AbortSignal): Promise<unknown> {
      update({ status: "uploading" });
      await checkFile();
      signal.throwIfAborted();
      let offset = (id ? await findOffset() : undefined) ?? (await createUpload());
      signal.throwIfAborted();
      report(offset);

      while (offset < file.size) {
        const start: number = offset;
        const headers = tus({ "Content-Type": CHUNK_TYPE, "Upload-Offset": String(start) });
        const chunk = file.slice(start, start + chunkSize);
        offset = offsetOf(await send("PATCH", `/${id}`, headers, abort.signal, chunk, (sent) => report(start + sent)));

        if (offset <= start) throw new UploadError("network", "The server stored nothing");

        failures = 0;
        report(offset);
      }

      update({ status: "finishing" });

      return (await send("POST", `/${id}/finish`, { "X-Longshore": "1" }, abort.signal)).body.data;
    }

    async function run(): Promise<unknown> {
      for (;;) {
        await gate?.opened;

        if (cancelled) throw new UploadError("cancelled", "The upload was cancelled");

        abort = new AbortController();
        const { signal } = abort;

        try {
          const data = await attempt(signal);
          remember(undefined);
          update({ status: "done" });

          return data;
        } catch (error) {
          if (signal.aborted) continue;

          const offline = globalThis.navigator?.onLine === false;

          if (!offline) failures++;

          const ended = error instanceof UploadError && (error.code === "expired" || error.code === "type_not_allowed");

          if (ended) remember(undefined);

          if (!(error instanceof UploadError) || stopCodes.has(error.code) || failures >= MAX_FAILURES) {
            update({ status: "error" });

            if (error instanceof UploadError) throw error;

            // From the app's headers function, or an answer that isn't Longshore's.
            throw Object.assign(new UploadError("network", error instanceof Error ? error.message : String(error)), { cause: error });
          }

          const delay = error.retryAfter ? error.retryAfter * 1000 : Math.min(500 * 2 ** (failures - 1), 8000);
          await new Promise<unknown>((done) => {
            signal.addEventListener("abort", done);

            if (offline) globalThis.addEventListener("online", done, { once: true, signal });
            else setTimeout(done, delay);
          });
        }
      }
    }

    return {
      result: Promise.race([run(), stopped]),
      get state() {
        return state;
      },
      pause() {
        if (state.status !== "uploading") return;

        let open = () => {};

        gate = { opened: new Promise((done) => (open = done)), open };
        failures = 0;
        update({ status: "paused" });
        abort.abort();
      },
      resume() {
        if (state.status !== "paused") return;

        update({ status: "uploading" });
        gate?.open();
        gate = undefined;
      },
      cancel() {
        if (cancelled || state.status === "done") return;

        cancelled = true;
        stop(new UploadError("cancelled", "The upload was cancelled"));
        abort.abort();
        gate?.open();

        if (id) void deleteUpload(id);

        remember(undefined);
        update({ status: "idle", progress: 0 });
      },
    };
  }

  return { upload: upload as unknown as UploadClient<U>["upload"] };
}
