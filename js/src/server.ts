import { typeAllowed } from "./detect.ts";
import { type ErrorCode, LongshoreError, statuses } from "./errors.ts";
import type { FailureReason, Route, Routes, Size, TypesOf, Upload, UploadTypes } from "./route.ts";
import { PART_SIZE, type State, type Store, type UploadRow } from "./store.ts";

const MAX_PARTS = 10_000;
const MAX_METADATA = 8 * 1024;
const RENEW_MS = 2_000;
// Every SLOW_BYTES of a chunk must arrive within SLOW_MS.
const SLOW_MS = 60_000;
const SLOW_BYTES = 512 * 1024;
// How long a chunk that must stop waits for the store. Shorter than a lock's lifetime.
const LATE_MS = 10_000;
// Cleanup gives up on failing hooks and input after this long.
const GIVE_UP_SECONDS = 7 * 86_400;
const DISCARD_MS = 60_000;
const DISCARD_BYTES = 64 * 1024 * 1024;
const CHUNK_TYPE = "application/offset+octet-stream";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface Config<R extends Routes> {
  /** Path the handler is mounted at, such as `/api/upload`. */
  basePath: string;
  store: Store;
  state: State;
  routes: R;
  /** Requests carrying file bytes that one process serves at once. Each holds up to 8 MB. Default 20. */
  maxConcurrent?: number;
}

export interface Longshore<R extends Routes> extends UploadTypes<TypesOf<R>> {
  handler(req: Request): Promise<Response>;
  /** Finishes uploads whose bytes all arrived and expires the rest. Run it on a schedule. */
  cleanup(options: { olderThan: `${number}${"m" | "h" | "d"}` }): Promise<{ finished: number; expired: number }>;
}

interface Resolved extends Omit<Route, "maxSize"> {
  name: string;
  maxSize: number;
}

const fail = (code: ErrorCode, message: string): never => {
  throw new LongshoreError(code, message);
};

const log = (message: string) => (error: unknown) => console.error(`longshore: ${message}`, error);

const normalizeType = (type: string) => type.split(";")[0]!.trim().toLowerCase();

function parseSize(size: Size): number {
  if (typeof size === "number") return size;

  const match = /^(\d+(?:\.\d+)?)(KB|MB|GB)$/.exec(size);

  return match ? Number(match[1]) * 1024 ** (["KB", "MB", "GB"].indexOf(match[2]!) + 1) : NaN;
}

function resolveRoutes(routes: Routes): Map<string, Resolved> {
  const resolved = new Map<string, Resolved>();

  for (const [name, route] of Object.entries(routes)) {
    const invalid = (problem: string) => {
      throw new Error(`longshore: route "${name}" ${problem}`);
    };

    const maxSize = parseSize(route.maxSize);

    if (!/^[\w-]+$/.test(name)) invalid("may only use letters, digits, - and _ in its name");

    if (!Number.isSafeInteger(maxSize) || maxSize <= 0) invalid(`has an invalid maxSize: ${route.maxSize}`);

    if (maxSize > PART_SIZE * MAX_PARTS) invalid("has a maxSize over the limit of 80 GB, which is 10,000 parts of 8 MB");

    if (!route.types?.length) invalid("needs at least one entry in types");

    if (route.authorize !== "public" && typeof route.authorize !== "function") {
      invalid('has no authorize. Use authorize: "public" to let anyone upload');
    }

    if (typeof route.onStored !== "function") invalid("has no onStored");

    resolved.set(name, { ...route, name, maxSize, types: route.types.map(normalizeType) });
  }

  return resolved;
}

function parseMetadata(header: string): Map<string, string> {
  if (header.length > MAX_METADATA) fail("invalid_input", "Upload-Metadata is over 8 KB");

  const values = new Map<string, string>();

  for (const pair of header.split(",")) {
    const [key, ...rest] = pair.trim().split(" ");

    if (!key) continue;

    const value = rest.join(" ");

    try {
      const bytes = Buffer.from(value, "base64");

      // Buffer skips characters that aren't base64.
      if (bytes.toString("base64") !== value) throw new Error("not base64");

      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

      if (text.includes("\0")) throw new Error("NUL");

      values.set(key, text);
    } catch {
      fail("invalid_input", `Upload-Metadata has an invalid value for ${key}`);
    }
  }

  return values;
}

function parseInteger(value: string | null, header: string): number {
  const number = value !== null && /^\d+$/.test(value) ? Number(value) : NaN;

  return Number.isSafeInteger(number) ? number : fail("invalid_input", `${header} is missing or invalid`);
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

async function parseInput(route: Resolved, input: unknown): Promise<unknown> {
  if (!route.input) return undefined;

  const result = await route.input["~standard"].validate(input);

  if (result.issues) fail("invalid_input", result.issues[0]?.message ?? "Invalid input");

  return (result as { value: unknown }).value;
}

async function authorize(route: Resolved, req: Request, input: unknown): Promise<string> {
  if (route.authorize === "public") return "public";

  let owner: unknown;

  try {
    owner = (await route.authorize({ req, input }))?.owner;
  } catch (error) {
    // tRPC and oRPC errors have a code instead of a status.
    const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };

    if (status === 401 || code === "UNAUTHORIZED") fail("unauthorized", "Sign in to upload");

    if (status !== 403 && code !== "FORBIDDEN") log(`authorize for route "${route.name}" threw`)(error);

    fail("forbidden", "You can't use this upload");
  }

  if (typeof owner !== "string" || !owner) {
    log(`authorize for route "${route.name}" returned no owner`)(owner);
    fail("forbidden", "You can't use this upload");
  }

  return owner as string;
}

async function callHook<T>(name: string, hook: () => T | Promise<T>): Promise<T> {
  try {
    return await hook();
  } catch (error) {
    log(`${name} failed`)(error);

    return fail("callback_failed", "The server could not process this upload");
  }
}

const toUpload = (row: Omit<UploadRow, "storedBytes" | "parts" | "status" | "result" | "failureReason">, input: unknown): Upload => ({
  uploadId: row.id,
  key: row.key,
  owner: row.owner,
  input,
  file: { name: row.fileName, type: row.contentType, size: row.size },
});

/** The body of a chunk, unless its length is zero. Some frameworks also pass an empty body on. */
const chunkOf = (req: Request) => (req.headers.get("content-length") === "0" ? null : req.body);

/** Reads the rest of a body that was answered early. Closing the connection hides the answer from a browser that is still sending. */
async function discard(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), DISCARD_MS);

  try {
    for (let left = DISCARD_BYTES; left > 0; ) {
      const { done, value } = await reader.read();

      if (done) return;

      left -= value.length;
    }

    await reader.cancel();
  } catch {
    // The client is gone.
  } finally {
    clearTimeout(timer);
  }
}

function errorResponse(error: unknown): Response {
  if (!(error instanceof LongshoreError)) {
    log("request failed")(error);
    error = new LongshoreError("storage_failed", "Storage is unavailable");
  }

  const { code, message } = error as LongshoreError;
  const headers: Record<string, string> = {};

  if (code === "busy") headers["Retry-After"] = "5";

  if (code === "unsupported_version") headers["Tus-Version"] = "1.0.0";

  return Response.json({ error: { code, message } }, { status: statuses[code], headers });
}

export function createLongshore<R extends Routes>(config: Config<R>): Longshore<R> {
  const { store, state, maxConcurrent = 20 } = config;
  const basePath = `/${config.basePath.split("/").filter(Boolean).join("/")}`;
  const routes = resolveRoutes(config.routes);

  if (!(maxConcurrent >= 1)) throw new Error("longshore: maxConcurrent must be at least 1");

  let active = 0;

  const routeFor = (name: string | undefined): Resolved =>
    routes.get(name ?? "") ?? fail("unknown_route", "No upload route with that name");

  /** Steps shared by every request for an existing upload. */
  async function load(req: Request, id: string) {
    const row = UUID.test(id) ? await state.get(id) : undefined;

    if (!row) return fail("not_found", "No such upload");

    const route = routeFor(row.route);
    const input = await parseInput(route, row.input);

    if ((await authorize(route, req, input)) !== row.owner) fail("forbidden", "You can't use this upload");

    if (row.status === "failed") {
      if (row.failureReason === "type_not_allowed") fail("type_not_allowed", "This file type is not allowed");

      fail("expired", "This upload has ended");
    }

    return { row, route, input };
  }

  async function withLock<T>(id: string, yields: boolean, work: (row: UploadRow, token: string, lost: AbortSignal) => Promise<T>) {
    const token = crypto.randomUUID();
    const row = await state.lock(id, token);

    if (!row) {
      await state.requestRelease(id);

      return fail("locked", "Another request is using this upload");
    }

    return holdLock(row, token, yields, (lost) => work(row, token, lost));
  }

  async function holdLock<T>(row: UploadRow, token: string, yields: boolean, work: (lost: AbortSignal) => Promise<T>) {
    const lost = new AbortController();
    let renewing = false;
    const timer = setInterval(async () => {
      if (renewing) return;

      renewing = true;

      try {
        const releaseRequested = await state.renew(row.id, token);

        if (releaseRequested === undefined || (releaseRequested && yields)) {
          lost.abort(new LongshoreError("locked", "Another request is using this upload"));
        }
      } catch (error) {
        // Not fatal: every write checks the token again.
        log("could not renew a lock")(error);
      } finally {
        renewing = false;
      }
    }, RENEW_MS);

    try {
      return await work(lost.signal);
    } finally {
      clearInterval(timer);
      await state.unlock(row.id, token).catch(log("could not release a lock"));
    }
  }

  async function withSlot<T>(work: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) fail("busy", "Too many uploads right now");

    active++;

    try {
      return await work();
    } finally {
      active--;
    }
  }

  /** Stores a request body part by part. Returns the new offset. */
  async function receive(route: Resolved, row: UploadRow, token: string, body: ReadableStream<Uint8Array>, lost: AbortSignal) {
    const buffer = new Uint8Array(Math.min(PART_SIZE, row.size - row.storedBytes));
    let offset = row.storedBytes;
    let filled = 0;
    const reader = body.getReader();
    // Ends a waiting read. Cancelling would too, but frameworks then close the connection before the answer is sent.
    const stop = () => reader.releaseLock();
    // A part that reached the store after the lock was released could replace what the next request sent.
    const late = new AbortController();
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const yieldLock = () => {
      stop();
      waiting = setTimeout(() => late.abort(lost.reason), LATE_MS);
    };

    lost.addEventListener("abort", yieldLock);
    let slow: ReturnType<typeof setTimeout> | undefined;
    let awaited = 0;

    const storePart = async () => {
      lost.throwIfAborted();
      // Only the client's time counts.
      clearTimeout(slow);
      awaited = 0;

      if (offset === 0 && !typeAllowed(buffer.subarray(0, filled), row.contentType, route.types)) {
        fail("type_not_allowed", "This file type is not allowed");
      }

      const number = offset / PART_SIZE + 1;
      const etag = await store.putPart(row.key, row.multipartId, number, buffer.subarray(0, filled), late.signal);
      offset += filled;
      filled = 0;

      if (!(await state.savePart(row.id, token, offset, { number, etag }))) {
        fail("locked", "Another request is using this upload");
      }
    };

    try {
      for (;;) {
        if (awaited <= 0) {
          clearTimeout(slow);
          slow = setTimeout(stop, SLOW_MS);
          awaited = SLOW_BYTES;
        }

        const { done, value } = await reader.read().catch(() => fail("storage_failed", "The connection dropped or was too slow"));
        lost.throwIfAborted();

        if (done) break;

        awaited -= value.length;

        for (let rest = value; rest.length > 0; ) {
          if (offset + filled === row.size) fail("too_large", "The chunk runs past Upload-Length");

          const target = Math.min(PART_SIZE, row.size - offset);
          const taken = rest.subarray(0, target - filled);
          buffer.set(taken, filled);
          filled += taken.length;
          rest = rest.subarray(taken.length);

          if (filled === target && offset + filled < row.size) await storePart();
        }
      }

      // The last part waits until here, so that a body which runs past the end doesn't complete the file.
      if (filled > 0 && offset + filled === row.size) await storePart();
    } catch (error) {
      throw lost.aborted ? lost.reason : error;
    } finally {
      clearTimeout(slow);
      clearTimeout(waiting);
      lost.removeEventListener("abort", yieldLock);
      stop();
    }

    if (filled > 0 && offset === row.storedBytes) fail("chunk_too_small", "Chunks must be a multiple of 8 MB");

    return offset;
  }

  function storeChunk(route: Resolved, input: unknown, id: string, offset: number, body: ReadableStream<Uint8Array>) {
    return withLock(id, true, async (row, token, lost) => {
      if (row.storedBytes !== offset) fail("offset_mismatch", "The chunk starts at the wrong byte");

      try {
        return await receive(route, row, token, body, lost);
      } catch (error) {
        if (error instanceof LongshoreError && error.code === "type_not_allowed") {
          await failUpload(route, row, input, token, "type_not_allowed");
        }

        throw error;
      }
    });
  }

  async function failUpload(route: Resolved, row: UploadRow, input: unknown, token: string, reason: FailureReason) {
    await callHook("onFailed", () => route.onFailed?.({ ...toUpload(row, input), reason }));

    if (!(await state.markFailed(row.id, token, reason))) fail("locked", "Another request is using this upload");

    await store.abort(row.key, row.multipartId).catch(log("could not abort a multipart upload"));

    if (reason === "cancelled" && row.storedBytes === row.size) await store.delete(row.key).catch(log("could not delete an object"));
  }

  /** Ends an upload that didn't change for that long, without calling a hook. A file that arrived stays in the store. */
  async function expireWithoutHook(row: UploadRow, token: string, olderThanSeconds: number): Promise<boolean> {
    const complete = row.storedBytes === row.size;

    if (complete) await store.complete(row.key, row.multipartId, row.parts);

    if (!(await state.markExpired(row.id, token, olderThanSeconds))) return false;

    if (!complete) await store.abort(row.key, row.multipartId).catch(log("could not abort a multipart upload"));

    return true;
  }

  /** Ends an upload that cleanup couldn't end for a week because of its hooks or input. Otherwise throws the error again. */
  async function giveUp(route: Resolved, row: UploadRow, token: string, olderThanSeconds: number, error: unknown) {
    // A store or database that fails can come back.
    const stuck = error instanceof LongshoreError && (error.code === "callback_failed" || error.code === "invalid_input");

    if (!stuck || !(await expireWithoutHook(row, token, Math.max(olderThanSeconds, GIVE_UP_SECONDS)))) throw error;

    log(`cleanup gave up on upload ${row.id}`)(error);

    try {
      const input = await parseInput(route, row.input);
      await callHook("onFailed", () => route.onFailed?.({ ...toUpload(row, input), reason: "expired" }));
    } catch {
      // The upload has ended, and the error is in the log.
    }
  }

  async function finishUpload(route: Resolved, row: UploadRow, input: unknown, token: string, cleaning = false): Promise<unknown> {
    await store.complete(row.key, row.multipartId, row.parts);
    const size = await store.size(row.key);

    if (size !== row.size) {
      if (size !== null) {
        const problem = new Error(`object ${row.key} has ${size} bytes instead of ${row.size}`);

        // A shared disk can show an old size for a moment, so clients try again. By the time of cleanup it is final.
        if (!cleaning) throw problem;

        log(`upload ${row.id} is damaged`)(problem);
      }

      await failUpload(route, row, input, token, "expired");
      fail("expired", "This upload has ended");
    }

    const result = await callHook("onStored", async () => {
      const value = await route.onStored(toUpload(row, input));

      return JSON.parse(JSON.stringify(value ?? null));
    });

    if (!(await state.markStored(row.id, token, result))) fail("locked", "Another request is using this upload");

    return result;
  }

  /** Checks a chunk's declared length before reading any of it. */
  function checkLength(req: Request, offset: number, size: number) {
    const header = req.headers.get("content-length");

    if (header === null) return;

    const end = offset + parseInteger(header, "Content-Length");

    if (end > size) fail("too_large", "The chunk runs past Upload-Length");

    if (end > offset && end < size && end - offset < PART_SIZE) {
      fail("chunk_too_small", "Chunks must be a multiple of 8 MB");
    }
  }

  async function create(req: Request): Promise<Response> {
    const metadata = parseMetadata(req.headers.get("upload-metadata") ?? "");
    const route = routeFor(metadata.get("route"));
    const size = parseInteger(req.headers.get("upload-length"), "Upload-Length");

    if (size === 0) fail("invalid_input", "The file is empty");

    if (size > route.maxSize) fail("too_large", "The file is too large");

    const contentType = normalizeType(metadata.get("filetype") ?? "");

    if (!route.types.includes(contentType)) fail("type_not_allowed", "This file type is not allowed");

    let rawInput: unknown;

    try {
      rawInput = JSON.parse(metadata.get("input") ?? "{}");
    } catch {
      fail("invalid_input", "The input is not valid JSON");
    }

    const input = await parseInput(route, rawInput);
    const owner = await authorize(route, req, input);

    const body = req.headers.get("content-type") === CHUNK_TYPE ? chunkOf(req) : null;

    if (body) checkLength(req, 0, size);

    const start = async () => {
      const id = crypto.randomUUID();
      const key = `uploads/${route.name}/${id}`;
      const multipartId = await store.create(key, contentType);
      const upload = { id, route: route.name, key, owner, input: rawInput, fileName: metadata.get("filename") ?? null, contentType, size, multipartId };
      const undo = () => store.abort(key, multipartId).catch(log("could not abort a multipart upload"));

      try {
        await state.insert(upload);
      } catch (error) {
        await undo();

        // SQLSTATE class 22 means the database can't store a value, and a retry won't change that. mysql2 calls it sqlState.
        const { code, sqlState = code } = error as { code?: unknown; sqlState?: unknown };

        if (String(sqlState).startsWith("22")) fail("invalid_input", "The input can't be stored");

        throw error;
      }

      try {
        await callHook("onStart", () => route.onStart?.(toUpload(upload, input)));
      } catch (error) {
        await undo();
        await state.delete(id);

        throw error;
      }

      let offset = 0;

      if (body) {
        try {
          offset = await storeChunk(route, input, id, 0, body);
        } catch (error) {
          if (error instanceof LongshoreError && error.code === "type_not_allowed") throw error;

          if (!(error instanceof LongshoreError)) log("could not store a first chunk")(error);

          offset = (await state.get(id))?.storedBytes ?? 0;
        }
      }

      return new Response(null, {
        status: 201,
        headers: { Location: `${basePath === "/" ? "" : basePath}/${id}`, "Upload-Offset": String(offset) },
      });
    };

    return body ? withSlot(start) : start();
  }

  async function patch(req: Request, id: string): Promise<Response> {
    const { row, route, input } = await load(req, id);

    if (req.headers.get("content-type") !== CHUNK_TYPE) fail("type_not_allowed", `Content-Type must be ${CHUNK_TYPE}`);

    const offset = parseInteger(req.headers.get("upload-offset"), "Upload-Offset");

    if (offset !== row.storedBytes) fail("offset_mismatch", "The chunk starts at the wrong byte");

    checkLength(req, offset, row.size);
    const body = chunkOf(req);
    const stored =
      offset === row.size || !body ? offset : await withSlot(() => storeChunk(route, input, id, offset, body));

    return new Response(null, { status: 204, headers: { "Upload-Offset": String(stored) } });
  }

  async function head(req: Request, id: string): Promise<Response> {
    const { row } = await load(req, id);
    const metadata = [`route ${base64(row.route)}`, `filetype ${base64(row.contentType)}`, `input ${base64(JSON.stringify(row.input))}`];

    if (row.fileName !== null) metadata.push(`filename ${base64(row.fileName)}`);

    return new Response(null, {
      headers: {
        "Upload-Offset": String(row.storedBytes),
        "Upload-Length": String(row.size),
        "Upload-Metadata": metadata.join(","),
        "Cache-Control": "no-store",
      },
    });
  }

  async function cancel(req: Request, id: string): Promise<Response> {
    const { row, route, input } = await load(req, id);

    if (row.status === "stored") fail("forbidden", "This upload is already finished");

    await withLock(id, false, (locked, token) => failUpload(route, locked, input, token, "cancelled"));

    return new Response(null, { status: 204 });
  }

  async function finish(req: Request, id: string): Promise<Response> {
    const { row, route, input } = await load(req, id);

    if (row.status === "stored") return Response.json({ uploadId: id, data: row.result });

    if (row.storedBytes < row.size) fail("incomplete", "Some bytes have not arrived yet");

    const data = await withLock(id, false, (locked, token) => finishUpload(route, locked, input, token));

    return Response.json({ uploadId: id, data });
  }

  function options(): Response {
    return new Response(null, {
      status: 204,
      headers: {
        "Tus-Version": "1.0.0",
        "Tus-Extension": "creation,creation-with-upload,termination",
        "Tus-Max-Size": String(Math.max(0, ...[...routes.values()].map((r) => r.maxSize))),
      },
    });
  }

  function dispatch(req: Request): Response | Promise<Response> {
    const { pathname } = new URL(req.url);
    const method = req.headers.get("x-http-method-override") ?? req.method;
    const inside = basePath === "/" || pathname === basePath || pathname.startsWith(`${basePath}/`);
    const [segment, action, ...extra] = pathname.slice(basePath.length).split("/").filter(Boolean);
    // Only Postgres ignores the case of an ID.
    const id = segment?.toLowerCase();

    if (!inside || extra.length > 0) fail("not_found", "No such upload");

    if (method === "OPTIONS") return options();

    if (id === undefined && method === "GET") {
      return Response.json({
        routes: Object.fromEntries([...routes.values()].map(({ name, maxSize, types }) => [name, { maxSize, types }])),
      });
    }

    if (action !== undefined) {
      if (action !== "finish" || method !== "POST") fail("not_found", "No such upload");

      if (req.headers.get("x-longshore") !== "1") fail("unsupported_version", "X-Longshore must be 1");

      return finish(req, id!);
    }

    const handlers = { PATCH: patch, HEAD: head, DELETE: cancel };
    const work =
      id === undefined
        ? method === "POST" && (() => create(req))
        : Object.hasOwn(handlers, method) && (() => handlers[method as keyof typeof handlers](req, id));

    if (!work) return fail("not_found", "No such upload");

    if (req.headers.get("tus-resumable") !== "1.0.0") fail("unsupported_version", "Tus-Resumable must be 1.0.0");

    return work();
  }

  return {
    async handler(req) {
      let res: Response;

      try {
        res = await dispatch(req);
      } catch (error) {
        res = errorResponse(error);
      }

      if (req.body && !req.body.locked) void discard(req.body);

      res.headers.set("Tus-Resumable", "1.0.0");

      return res;
    },

    async cleanup({ olderThan }) {
      const match = /^(\d+(?:\.\d+)?)([mhd])$/.exec(olderThan);

      if (!match) throw new Error(`longshore: invalid olderThan: ${olderThan}`);

      const seconds = Number(match[1]) * { m: 60, h: 3_600, d: 86_400 }[match[2] as "m" | "h" | "d"];
      const counts = { finished: 0, expired: 0 };

      for (let after = "00000000-0000-0000-0000-000000000000"; ; ) {
        const token = crypto.randomUUID();
        const row = await state.lockStale(token, after, seconds);

        if (!row) return counts;

        after = row.id;
        let outcome: keyof typeof counts = "expired";

        try {
          await holdLock(row, token, false, async () => {
            const route = routes.get(row.route);

            if (!route) {
              // Cleanup takes complete uploads after a minute. That is too early here, because a server that is about to be
              // updated doesn't know the newest routes.
              if (!(await expireWithoutHook(row, token, seconds))) fail("unknown_route", "No upload route with that name");

              return;
            }

            try {
              const input = await parseInput(route, row.input);

              if (row.storedBytes < row.size) return await failUpload(route, row, input, token, "expired");

              await finishUpload(route, row, input, token, true);
              outcome = "finished";
            } catch (error) {
              await giveUp(route, row, token, seconds, error);
            }
          });
        } catch (error) {
          // finishUpload ends an upload without a usable object, and then says so with this error.
          if (!(error instanceof LongshoreError && error.code === "expired")) {
            log(`cleanup could not end upload ${row.id}`)(error);
            continue;
          }
        }

        counts[outcome]++;
      }
    },
  };
}
