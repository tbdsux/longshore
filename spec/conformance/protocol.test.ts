import { once } from "node:events";
import net from "node:net";
import * as tus from "tus-js-client";
import { afterAll, describe, expect, test } from "vitest";
import {
  cancel, cleanup, close, create, db, dropParts, events, finish, head, idOf, KEEPS_PARTS, MB, metadata, mp4, multipartExists, nextUrl, object,
  objectType, openPatch, patch, progress, replaceObject, replacePart, row, send, servers, sha256, sleep, start, STATE, STORE,
  stream, until,
} from "./helpers.ts";

afterAll(close);

const PART = 8 * MB;
const small = mp4(1000);
const notes = (body: string | Uint8Array, options = {}) =>
  create({ meta: { route: "notes", filetype: "text/plain" }, body: Buffer.from(body as string), user: null, ...options });

describe("server information", () => {
  test("GET reports the limits of each route", async () => {
    const res = await fetch(`${nextUrl()}/api/upload`);
    expect(res.status).toBe(200);
    expect(res.headers.get("tus-resumable")).toBe("1.0.0");
    expect(await res.json()).toEqual({
      routes: {
        video: { maxSize: 500 * MB, types: ["video/mp4", "video/quicktime"] },
        notes: { maxSize: MB, types: ["text/plain"] },
      },
    });
  });

  test("OPTIONS reports tus support", async () => {
    const res = await fetch(`${nextUrl()}/api/upload`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("tus-version")).toBe("1.0.0");
    expect(res.headers.get("tus-extension")).toBe("creation,creation-with-upload,termination");
    expect(res.headers.get("tus-max-size")).toBe(String(500 * MB));
    // A CORS preflight asks about the path of the request that follows.
    const id = crypto.randomUUID();

    for (const [path, status] of [[`/${id}`, 204], [`/${id}/finish`, 204], [`/${id}/finish/x`, 404]] as const) {
      expect((await send(path, { method: "OPTIONS" })).status, path).toBe(status);
    }
  });

  test("every request needs its version header", async () => {
    const id = await start();

    for (const [path, method] of [["", "POST"], [`/${id}`, "PATCH"], [`/${id}`, "HEAD"], [`/${id}`, "DELETE"], [`/${id}/finish`, "POST"]] as const) {
      const res = await send(path, { method, headers: { "Tus-Resumable": "0.2.2", "X-Longshore": "0" } });
      expect(res.status, `${method} ${path}`).toBe(412);
      expect(res.headers.get("tus-version")).toBe("1.0.0");

      if (method !== "HEAD") expect(res.code).toBe("unsupported_version");
    }
  });

  test("other paths and methods are not found", async () => {
    const id = await start();

    for (const [path, method] of [[`/${id}`, "GET"], ["", "PUT"], [`/${id}/other`, "POST"], [`/${id}/finish`, "GET"], [`/${id}/finish/x`, "POST"]] as const) {
      const res = await send(path, { method });
      expect([res.status, res.code], `${method} ${path}`).toEqual([404, "not_found"]);
    }
  });

  test("X-HTTP-Method-Override replaces the method", async () => {
    const id = await start({ size: PART });
    const res = await patch(id, 0, mp4(PART), { method: "POST", headers: { "X-HTTP-Method-Override": "PATCH" } });
    expect([res.status, res.offset]).toEqual([204, PART]);
    // The header counts even if it is empty, and no method is called that.
    expect((await send("", { headers: { "X-HTTP-Method-Override": "" } })).code).toBe("not_found");
  });
});

describe("create", () => {
  const cases: [string, Parameters<typeof create>[0], number, string][] = [
    ["unknown route", { meta: { route: "nope" } }, 404, "unknown_route"],
    ["empty file", { size: 0 }, 400, "invalid_input"],
    ["length over 2^53", { headers: { "Upload-Length": "9007199254740993" } }, 400, "invalid_input"],
    ["bad length", { headers: { "Upload-Length": "ten" } }, 400, "invalid_input"],
    ["negative length", { headers: { "Upload-Length": "-1" } }, 400, "invalid_input"],
    ["too large", { size: 500 * MB + 1 }, 413, "too_large"],
    ["declared type", { meta: { filetype: "image/png" } }, 415, "type_not_allowed"],
    ["missing input field", { meta: { input: "{}" } }, 400, "invalid_input"],
    ["wrong input type", { input: { projectId: 5 } }, 400, "invalid_input"],
    ["input that is not JSON", { meta: { input: "{" } }, 400, "invalid_input"],
    ["NUL in the file name", { meta: { filename: "a\0" } }, 400, "invalid_input"],
    ["bad base64", { headers: { "Upload-Metadata": `${metadata({ route: "video" })},filename ***` } }, 400, "invalid_input"],
    ["base64 without padding", { headers: { "Upload-Metadata": `${metadata({ route: "video", filetype: "video/mp4", input: '{"projectId":"p"}' })},filename YQ` } }, 400, "invalid_input"],
    ["more than one value", { headers: { "Upload-Metadata": `${metadata({ route: "video", filetype: "video/mp4", input: '{"projectId":"p"}' })},filename YWJj ZGVm` } }, 400, "invalid_input"],
    ["long metadata", { meta: { filename: "x".repeat(8000) } }, 400, "invalid_input"],
    ["no user", { user: null }, 401, "unauthorized"],
    ["blocked user", { user: "mallory" }, 403, "forbidden"],
    ["first chunk past the end", { size: 10, body: small }, 413, "too_large"],
    ["first chunk too small", { size: 20 * MB, body: small }, 400, "chunk_too_small"],
  ];
  test.each(cases)("rejects: %s", async (_name, options, status, code) => {
    const res = await create(options);
    expect([res.status, res.code]).toEqual([status, code]);
    expect(res.headers.get("tus-resumable")).toBe("1.0.0");
    expect(res.json.error.message).toEqual(expect.any(String));
  });

  test("accepts a backslash before u0000, which is not a NUL", async () => {
    const id = await start({ input: { projectId: "\\u0000" } });
    expect((await row(id)).input).toEqual({ projectId: "\\u0000" });
  });

  test.each([
    ["half a surrogate pair", '{"projectId":"\\ud83d"}', ["postgres", "mysql"]],
    ["NUL", '{"projectId":"a\\u0000"}', ["postgres"]],
    // JavaScript reads it as 0. The other servers save the text they received.
    ["a tiny number", '{"projectId":"p","n":1e-200000}', []],
  ])("input that a database can't store is not a server error: %s", async (_name, input, refusedBy) => {
    const res = await create({ meta: { input } });

    if (refusedBy.includes(STATE)) expect([res.status, res.code]).toEqual([400, "invalid_input"]);
    else expect([201, 400]).toContain(res.status);
  });

  test("saves a validated copy and calls onStart before any bytes", async () => {
    const res = await create({ size: 20 * MB, meta: { filename: "naïve 🎬.mp4", filetype: "Video/MP4; codecs=avc1" } });
    expect([res.status, res.offset]).toEqual([201, 0]);
    expect(res.headers.get("location")).toMatch(/^\/api\/upload\/[0-9a-f-]{36}$/);
    const id = idOf(res);
    expect(await events(id)).toEqual(["start:alice"]);
    expect(await row(id)).toMatchObject({
      route: "video", object_key: `uploads/video/${id}`, owner: "alice", input: { projectId: "p1" },
      file_name: "naïve 🎬.mp4", content_type: "video/mp4", size: String(20 * MB), stored_bytes: "0", status: "uploading", lock_token: null,
    });
  });

  test("a failed onStart leaves nothing behind", async () => {
    const before = await progress.count();
    const res = await create({ input: { failStart: true } });
    expect([res.status, res.code]).toEqual([500, "callback_failed"]);
    expect(await progress.count()).toBe(before);
    const { rows } = await db.query("select upload_id from conformance_events order by id desc limit 1");
    expect(await events(rows[0].upload_id)).toEqual(["start:alice"]);
  });
});

describe("finish", () => {
  test("a small file needs only create and finish", async () => {
    const res = await create({ body: small });
    expect([res.status, res.offset]).toEqual([201, 1000]);
    const id = idOf(res);
    expect(await object(id)).toBeUndefined();

    const done = await finish(id);
    expect([done.status, done.json]).toEqual([200, { uploadId: id, data: { fileId: id, size: 1000 } }]);
    expect(await object(id)).toBe(sha256(small));

    // A repeat, as after a lost response, returns the saved result without running the hook.
    expect((await finish(id)).json).toEqual(done.json);
    expect(await events(id)).toEqual(["start:alice", "stored:1000"]);
  });

  test("onStored fails once, and the retry returns the result", async () => {
    const id = await start({ body: small, input: { failStored: 1 } });
    const failed = await finish(id);
    expect([failed.status, failed.code]).toEqual([500, "callback_failed"]);
    expect(await object(id)).toBe(sha256(small));
    expect((await finish(id)).json).toEqual({ uploadId: id, data: { fileId: id, size: 1000 } });
    expect(await events(id)).toEqual(["start:alice", "stored:1000", "stored:1000"]);
  });

  test("is refused while bytes are missing", async () => {
    const res = await finish(await start());
    expect([res.status, res.code]).toEqual([409, "incomplete"]);
  });

  test("never runs onStored twice at once", async () => {
    const id = await start({ body: small, input: { slowStored: 3000 } });
    const first = finish(id);
    await until(() => events(id), (list) => list.length === 2);
    expect((await finish(id)).code).toBe("locked");
    expect((await first).status).toBe(200);
    expect((await finish(id)).status).toBe(200);
    expect(await events(id)).toEqual(["start:alice", "stored:1000"]);
  });

  test("keeps running after the client disconnects", async () => {
    const id = await start({ body: small, input: { slowStored: 1000 } });
    const abort = new AbortController();
    const request = fetch(`${nextUrl()}/api/upload/${id}/finish`, {
      method: "POST", headers: { "X-Longshore": "1", Authorization: "Bearer alice" }, signal: abort.signal,
    }).catch(() => "aborted");
    await until(() => events(id), (list) => list.length === 2);
    abort.abort();
    expect(await request).toBe("aborted");
    expect((await until(() => row(id), (r) => r.status === "stored")).status).toBe("stored");
    expect(await events(id)).toEqual(["start:alice", "stored:1000"]);
  });

  test.skipIf(STORE === "disk" || STORE === "dropbox")("gives the object the declared type", async () => {
    const id = await start({ body: small });
    await finish(id);
    expect(await objectType(id)).toBe("video/mp4");
  });

  test("expires an upload whose parts are gone from the store", async () => {
    const id = await start({ body: small });
    await dropParts(id);
    const res = await finish(id);
    expect([res.status, res.code]).toEqual([410, "expired"]);
    expect(await events(id)).toEqual(["start:alice", "failed:expired"]);
  });

  test.runIf(STORE === "s3")("works after a late copy replaced a part", async () => {
    const file = mp4(PART + 1000);
    const id = await start({ size: file.length });
    expect((await patch(id, 0, file)).offset).toBe(file.length);
    // With a KMS key, even the same bytes get another ETag. Without one, that takes other bytes.
    const late = Buffer.from(file.subarray(0, PART));
    late.write("late", PART - 4);
    await replacePart(id, 1, late);
    expect((await finish(id)).status).toBe(200);
    expect(await object(id)).toBe(sha256(Buffer.concat([late, file.subarray(PART)])));
  });
});

describe("chunks", () => {
  const file = mp4(20 * MB);

  test("resume across servers and match the source", async () => {
    const id = await start({ size: file.length });
    expect((await patch(id, 0, file.subarray(0, PART))).offset).toBe(PART);
    const asked = await head(id);
    expect([asked.status, asked.offset, asked.headers.get("upload-length")]).toEqual([200, PART, String(file.length)]);
    expect(asked.headers.get("cache-control")).toBe("no-store");
    expect((await patch(id, PART, file.subarray(PART))).offset).toBe(file.length);
    expect((await finish(id)).status).toBe(200);
    expect(await object(id)).toBe(sha256(file));
  });

  test("find an upload whose ID is written in upper case", async () => {
    const id = await start({ size: PART });
    const upper = id.toUpperCase();
    expect((await patch(upper, 0, mp4(PART))).offset).toBe(PART);
    expect((await head(upper)).offset).toBe(PART);
    expect((await finish(upper)).json).toEqual({ uploadId: id, data: { fileId: id, size: PART } });
  });

  test("drop trailing bytes that don't fill a part", async () => {
    const id = await start({ size: file.length });
    expect((await patch(id, 0, file.subarray(0, PART + 5))).offset).toBe(PART);
    expect((await row(id)).parts).toEqual([{ number: 1, etag: expect.any(String) }]);
  });

  test("are rejected when they don't fit", async () => {
    const id = await start({ size: file.length });
    const cases: [string, Promise<{ status: number; code?: string }>, number, string][] = [
      ["wrong offset", patch(id, PART, file.subarray(PART)), 409, "offset_mismatch"],
      ["too small", patch(id, 0, file.subarray(0, MB)), 400, "chunk_too_small"],
      ["past the end", patch(id, 0, Buffer.concat([file, small])), 413, "too_large"],
      ["no offset", patch(id, 0, file.subarray(0, PART), { headers: { "Upload-Offset": "" } }), 400, "invalid_input"],
      ["wrong content type", patch(id, 0, file.subarray(0, PART), { headers: { "Content-Type": "video/mp4" } }), 415, "type_not_allowed"],
      ["unknown upload", patch(crypto.randomUUID(), 0, small), 404, "not_found"],
      ["bad ID", patch("nope", 0, small), 404, "not_found"],
    ];

    for (const [name, request, status, code] of cases) {
      const res = await request;
      expect([res.status, res.code], name).toEqual([status, code]);
    }

    const huge = openPatch(id, 0, 2 ** 53);
    void huge.write(Buffer.from("x"));
    expect(await huge.status, "length over 2^53").toBe(400);
    huge.destroy();
    expect((await row(id)).stored_bytes).toBe("0");
  });

  test("without Content-Length can't run past the end", async () => {
    const whole = file.subarray(0, PART + 1000);
    const id = await start({ size: whole.length });
    const refused = await patch(id, 0, stream(file.subarray(0, PART + 1001)));
    expect([refused.status, refused.code]).toEqual([413, "too_large"]);
    // The last part isn't stored. Otherwise cleanup would finish an upload that the client was told is refused.
    expect((await head(id)).offset).toBe(PART);
    expect((await patch(id, PART, stream(whole.subarray(PART)))).offset).toBe(whole.length);
    expect((await finish(id)).status).toBe(200);
    expect(await object(id)).toBe(sha256(whole));
    // The length comes before the type, so this doesn't end the upload.
    const short = await start({ size: 1000 });
    expect((await patch(short, 0, stream(Buffer.alloc(1001, "x")))).code).toBe("too_large");
    expect((await patch(short, 0, stream(small))).offset).toBe(1000);
  });

  test("an empty chunk changes nothing", async () => {
    const id = await start({ size: file.length });
    const res = await patch(id, 0, new Uint8Array());
    expect([res.status, res.offset]).toEqual([204, 0]);
  });

  test("a cut connection keeps whole parts and never creates an object", async () => {
    const id = await start({ size: file.length });
    const request = openPatch(id, 0, file.length);
    await request.write(file.subarray(0, PART + 2 * MB));
    await until(() => row(id), (r) => r.stored_bytes === String(PART));
    request.destroy();
    const after = await until(() => row(id), (r) => r.lock_token === null);
    expect([after.stored_bytes, after.lock_token]).toEqual([String(PART), null]);
    expect(await object(id)).toBeUndefined();
    expect((await patch(id, PART, file.subarray(PART))).offset).toBe(file.length);
    expect((await finish(id)).status).toBe(200);
    expect(await object(id)).toBe(sha256(file));
  });
});

describe("early answers", () => {
  // The body is still on its way when the server refuses it. The client must get the answer, not a broken connection.
  const wrong = Buffer.alloc(48 * MB, "x");

  test.each([1, 2, 3])("reach a client that is still sending (%i)", async () => {
    const refused = await create({ body: mp4(PART), user: "mallory" });
    expect([refused.status, refused.code]).toEqual([403, "forbidden"]);
    const id = await start({ size: wrong.length });
    expect((await patch(id, 0, wrong, { user: null })).code).toBe("unauthorized");
    expect((await patch(id, 0, wrong)).code).toBe("type_not_allowed");
  });

  test("don't stop the server from reading the rest", async () => {
    const { hostname, port } = new URL(nextUrl());
    const socket = net.connect(Number(port), hostname);
    let broken: unknown;
    socket.on("error", (error) => (broken = error));
    socket.on("close", () => (broken ??= "closed"));
    const headers = {
      Host: `${hostname}:${port}`, "Tus-Resumable": "1.0.0", "Content-Type": "application/offset+octet-stream", "Content-Length": PART,
      Authorization: "Bearer mallory", "Upload-Length": PART,
      "Upload-Metadata": metadata({ route: "video", filetype: "video/mp4", input: '{"projectId":"p"}' }),
    };
    socket.write(`POST /api/upload HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
    socket.write(Buffer.alloc(MB));
    const [answer] = (await once(socket, "data")) as [Buffer];
    expect(answer.toString()).toMatch(/^HTTP\/1.1 403 /);

    // Slow enough to outlast a server that only waits a moment.
    for (let sent = MB; sent < PART; sent += MB) {
      await sleep(250);

      if (!broken) await new Promise((done) => socket.write(Buffer.alloc(MB), done));
    }

    socket.destroy();
    expect(broken).toBeUndefined();
  });
});

describe("ownership", () => {
  test("is checked on every request", async () => {
    const id = await start({ size: PART });

    for (const [user, status, code] of [["bob", 403, "forbidden"], ["mallory", 403, "forbidden"], [null, 401, "unauthorized"]] as const) {
      expect((await head(id, { user })).status).toBe(status);

      for (const res of [await patch(id, 0, mp4(PART), { user }), await cancel(id, { user }), await finish(id, { user })]) {
        expect([res.status, res.code]).toEqual([status, code]);
      }
    }

    expect(await events(id)).toEqual(["start:alice"]);
  });

  test("a public route needs no user", async () => {
    const id = idOf(await notes("hello"));
    expect((await finish(id, { user: null })).json.data).toEqual({ fileId: id, size: 5 });
    expect((await row(id)).owner).toBe("public");
  });
});

describe("types", () => {
  test("a wrong first chunk ends the upload", async () => {
    const id = await start({ size: 1000 });
    const res = await patch(id, 0, Buffer.alloc(1000, "x"));
    expect([res.status, res.code]).toEqual([415, "type_not_allowed"]);
    expect((await head(id)).status).toBe(415);
    expect((await finish(id)).code).toBe("type_not_allowed");
    expect(await events(id)).toEqual(["start:alice", "failed:type_not_allowed"]);
    expect(await multipartExists(id)).toBe(KEEPS_PARTS);
  });

  test("the first chunk inside create is checked too", async () => {
    const res = await create({ body: Buffer.alloc(1000, "x") });
    expect([res.status, res.code]).toEqual([415, "type_not_allowed"]);
  });

  test("a failed onFailed inside create leaves the upload to be checked again", async () => {
    const wrong = Buffer.alloc(1000, "x");
    const res = await create({ body: wrong, input: { failFailed: 1 } });
    expect([res.status, res.offset]).toEqual([201, 0]);
    const id = idOf(res);
    expect((await patch(id, 0, wrong)).code).toBe("type_not_allowed");
    expect(await events(id)).toEqual(["start:alice", "failed:type_not_allowed", "failed:type_not_allowed"]);
  });

  test("another allowed type is fine", async () => {
    const mov = Buffer.concat([Buffer.from("\0\0\0\x14ftypqt  ", "latin1"), Buffer.alloc(100)]);
    expect((await create({ body: mov })).status).toBe(201);
  });

  test("a type without a signature is trusted unless the bytes match another", async () => {
    for (const text of ["plain text", "The free software", "The wide ocean", "Can skip this"]) expect((await notes(text)).status, text).toBe(201);

    expect((await notes(Buffer.from("89504e470d0a1a0a", "hex"))).code).toBe("type_not_allowed");
  });
});

describe("cancel", () => {
  test("aborts the upload and calls onFailed once", async () => {
    const id = await start({ size: 20 * MB, body: mp4(20 * MB).subarray(0, PART) });
    expect(await multipartExists(id)).toBe(true);
    expect((await cancel(id)).status).toBe(204);
    expect((await head(id)).status).toBe(410);
    expect((await cancel(id)).code).toBe("expired");
    expect(await events(id)).toEqual(["start:alice", "failed:cancelled"]);
    expect(await multipartExists(id)).toBe(KEEPS_PARTS);
  });

  test("never touches a finished file", async () => {
    const id = await start({ body: small });
    await finish(id);
    expect((await cancel(id)).code).toBe("forbidden");
    expect((await patch(id, 0, small)).code).toBe("offset_mismatch");
    expect((await patch(id, 1000, small)).code).toBe("too_large");
    expect((await head(id)).offset).toBe(1000);
    expect(await object(id)).toBe(sha256(small));
  });

  test("deletes the object when only onStored had failed", async () => {
    const id = await start({ body: small, input: { failStored: 9 } });
    await finish(id);
    expect(await object(id)).toBe(sha256(small));
    expect((await cancel(id)).status).toBe(204);
    expect(await object(id)).toBeUndefined();
  });

  test("a failed onFailed can be retried", async () => {
    const id = await start({ input: { failFailed: 1 } });
    expect((await cancel(id)).code).toBe("callback_failed");
    expect((await row(id)).status).toBe("uploading");
    expect((await cancel(id)).status).toBe(204);
    expect(await events(id)).toEqual(["start:alice", "failed:cancelled", "failed:cancelled"]);
  });
});

describe("locking", () => {
  test("a stalled request lets go when another one asks", async () => {
    const file = mp4(PART);
    const id = await start({ size: PART });
    const stalled = openPatch(id, 0, PART);
    await stalled.write(file.subarray(0, MB));
    await until(() => row(id), (r) => r.lock_token !== null);
    const refused = await patch(id, 0, file);
    expect([refused.status, refused.code]).toEqual([423, "locked"]);
    const retried = await until(() => patch(id, 0, file), (res) => res.status !== 423, 5000);
    expect([retried.status, retried.offset]).toEqual([204, PART]);
    expect([423, 0]).toContain(await stalled.status);
    stalled.destroy();
  });

  test("a request that lost its lock can't write", async () => {
    const file = mp4(PART);
    const id = await start({ size: PART });
    const request = openPatch(id, 0, PART);
    await request.write(file.subarray(0, MB));
    await until(() => row(id), (r) => r.lock_token !== null);
    await progress.stealLock(id);
    await request.write(file.subarray(MB));
    expect(await request.status).toBe(423);
    expect((await row(id)).stored_bytes).toBe("0");
    expect((await cancel(id)).code).toBe("locked");
    await progress.expireLock(id);
    expect((await patch(id, 0, file)).offset).toBe(PART);
  });

  test.runIf(STORE === "gcs")("a part on its way to the store is saved before the lock is released", async () => {
    const file = mp4(2 * PART);
    file.write("slow", PART - 4);
    const id = await start({ size: file.length });
    const sending = openPatch(id, 0, file.length);
    await sending.write(file.subarray(0, PART));
    await until(() => row(id), (r) => r.lock_token !== null);
    expect((await patch(id, 0, file)).code).toBe("locked");
    const { stored_bytes } = await until(() => row(id), (r) => r.lock_token === null, 15_000);
    expect(stored_bytes).toBe(String(PART));
    expect([423, 0]).toContain(await sending.status);
    sending.destroy();
    expect((await patch(id, PART, file.subarray(PART))).offset).toBe(file.length);
    await finish(id);
    expect(await object(id)).toBe(sha256(file));
  });

  test.runIf(STORE === "gcs")("a store that hangs can't keep the lock", async () => {
    const file = mp4(PART);
    const id = await start({ size: PART });
    const hanging = Buffer.from(file);
    hanging.write("hang", PART - 4);
    const sending = openPatch(id, 0, PART);
    await sending.write(hanging);
    await until(() => row(id), (r) => r.lock_token !== null);
    expect((await patch(id, 0, file)).code).toBe("locked");
    const retried = await until(() => patch(id, 0, file), (res) => res.status !== 423, 20_000);
    expect([retried.status, retried.offset]).toEqual([204, PART]);
    expect([423, 0]).toContain(await sending.status);
    sending.destroy();
    await finish(id);
    expect(await object(id)).toBe(sha256(file));
  });

  test("a full server is busy", async () => {
    const { url } = servers[0]!;
    const ids = await Promise.all([1, 2, 3, 4, 5].map(() => start({ size: PART })));
    const open = ids.slice(0, 4).map((id) => openPatch(id, 0, PART, url));
    await Promise.all(open.map((request) => request.write(mp4(MB))));

    for (const id of ids.slice(0, 4)) await until(() => row(id), (r) => r.lock_token !== null);

    const res = await patch(ids[4]!, 0, mp4(PART), { url });
    expect([res.status, res.code, res.headers.get("retry-after")]).toEqual([503, "busy", "5"]);
    // Without bytes, a request needs no slot.
    const empty = new Uint8Array();
    expect((await patch(ids[4]!, 0, empty, { url })).status).toBe(204);
    expect((await create({ size: PART, body: empty, url })).status).toBe(201);

    for (const request of open) request.destroy();

    const retried = await until(() => patch(ids[4]!, 0, mp4(PART), { url }), (r) => r.status !== 503);
    expect(retried.status).toBe(204);
  });
});

describe("cleanup", () => {
  test("finishes complete uploads and expires the rest", async () => {
    await cleanup(0); // Ends everything that other tests left open.
    const complete = await start({ body: small });
    const failing = await start({ body: small, input: { failStored: 1 } });
    const abandoned = await start({ size: PART });
    const paused = await start({ size: PART });
    const fresh = await start({ body: small });

    for (const id of [complete, failing, paused]) await progress.age(id, 2);

    await progress.age(abandoned, 61);

    expect(await cleanup(60)).toEqual({ finished: 1, expired: 1 });
    expect((await row(complete)).result).toEqual({ fileId: complete, size: 1000 });
    expect(await events(abandoned)).toEqual(["start:alice", "failed:expired"]);
    expect((await head(abandoned)).status).toBe(410);
    expect(await multipartExists(abandoned)).toBe(KEEPS_PARTS);

    for (const id of [failing, paused, fresh]) expect((await row(id)).status).toBe("uploading");

    // The upload whose hook failed is kept and finished by the next run.
    expect(await cleanup(60)).toEqual({ finished: 1, expired: 0 });
    expect((await finish(failing)).json.data).toEqual({ fileId: failing, size: 1000 });
  });

  test("ends uploads of a removed route, and keeps the files that arrived", async () => {
    await cleanup(0);
    const whole = await start({ body: small });
    const recent = await start({ body: small });
    const partial = await start({ size: 20 * MB, body: mp4(20 * MB).subarray(0, PART) });

    for (const id of [whole, recent, partial]) {
      await progress.removeRoute(id);
      await progress.age(id, id === recent ? 2 : 61);
    }

    expect(await cleanup(60)).toEqual({ finished: 0, expired: 2 });

    for (const id of [whole, partial]) {
      expect(await row(id)).toMatchObject({ status: "failed", failure_reason: "expired", lock_token: null });
      expect(await events(id)).toEqual(["start:alice"]);
    }

    expect(await object(whole)).toBe(sha256(small));
    expect(await multipartExists(partial)).toBe(KEEPS_PARTS);
    // It could belong to a new route that only other servers have so far.
    expect((await row(recent)).status).toBe("uploading");
  });

  test("ends uploads whose object is missing or has the wrong size, and deletes nothing", async () => {
    await cleanup(0);
    const other = mp4(500);
    const wrong = await start({ body: small, input: { failStored: 1 } });
    await finish(wrong);
    await replaceObject(wrong, other);
    // A shared disk can show an old size for a moment, so the client tries again.
    expect((await finish(wrong)).code).toBe("storage_failed");
    expect((await row(wrong)).status).toBe("uploading");
    const missing = await start({ body: small });
    await dropParts(missing);

    for (const id of [wrong, missing]) await progress.age(id, 2);

    expect(await cleanup(60)).toEqual({ finished: 0, expired: 2 });
    expect((await finish(wrong)).code).toBe("expired");
    expect(await events(wrong)).toEqual(["start:alice", "stored:1000", "failed:expired"]);
    expect(await events(missing)).toEqual(["start:alice", "failed:expired"]);
    expect(await object(wrong)).toBe(sha256(other));
  });

  test("gives up after a week of failing hooks or input, and keeps the files that arrived", async () => {
    await cleanup(0);
    const week = 7 * 24 * 60;
    const storing = await start({ body: small, input: { failStored: 9 } });
    const failing = await start({ size: 20 * MB, body: mp4(20 * MB).subarray(0, PART), input: { failFailed: 9 } });
    const refused = await start({ body: small });
    const recent = await start({ body: small, input: { failStored: 9 } });
    await progress.breakInput(refused);

    for (const id of [storing, failing, refused, recent]) await progress.age(id, id === recent ? week - 60 : week + 1);

    expect(await cleanup(60)).toEqual({ finished: 0, expired: 3 });

    for (const id of [storing, failing, refused]) {
      expect(await row(id)).toMatchObject({ status: "failed", failure_reason: "expired", lock_token: null });
    }

    expect(await events(storing)).toEqual(["start:alice", "stored:1000", "failed:expired"]);
    // The last call comes after the upload has ended, so it may fail.
    expect(await events(failing)).toEqual(["start:alice", "failed:expired", "failed:expired"]);
    expect(await events(refused)).toEqual(["start:alice"]);
    expect(await multipartExists(failing)).toBe(KEEPS_PARTS);

    for (const id of [storing, refused]) expect(await object(id)).toBe(sha256(small));

    expect((await row(recent)).status).toBe("uploading");
    expect((await cancel(recent)).status).toBe(204);
  });

  test("shares the work between runs at the same time", async () => {
    await cleanup(0);
    const ids = await Promise.all(Array.from({ length: 40 }, () => start({ size: PART })));
    await Promise.all(ids.map((id) => progress.age(id, 61)));
    const runs = await Promise.all([1, 2, 3, 4].map(() => cleanup(60)));
    expect(runs.reduce((sum, run) => sum + run.expired, 0)).toBe(ids.length);

    for (const id of ids) expect(await events(id)).toEqual(["start:alice", "failed:expired"]);
  });
});

describe("tus-js-client", () => {
  const file = mp4(40 * MB);
  const upload = (options: Partial<tus.UploadOptions>) =>
    new Promise<tus.Upload>((done, reject) => {
      const client: tus.Upload = new tus.Upload(file, {
        endpoint: `${nextUrl()}/api/upload`,
        chunkSize: PART,
        retryDelays: [100, 500, 1000, 2000],
        headers: { Authorization: "Bearer alice" },
        metadata: { route: "video", input: '{"projectId":"p1"}', filename: "a.mp4", filetype: "video/mp4" },
        onSuccess: () => done(client),
        onError: reject,
        ...options,
      });
      client.start();
    });

  test.each([false, true])("uploads a file (first chunk inside create: %s)", async (uploadDataDuringCreation) => {
    const id = (await upload({ uploadDataDuringCreation })).url!.split("/").pop()!;
    expect((await finish(id)).status).toBe(200);
    expect(await object(id)).toBe(sha256(file));
  });

  test("resumes and cancels", async () => {
    const uploadUrl = await new Promise<string>((done, reject) => {
      const client: tus.Upload = new tus.Upload(file, {
        endpoint: `${nextUrl()}/api/upload`,
        chunkSize: PART,
        headers: { Authorization: "Bearer alice" },
        metadata: { route: "video", input: '{"projectId":"p1"}', filetype: "video/mp4" },
        onChunkComplete: (_size, sent) => {
          if (sent === 2 * PART) client.abort().then(() => done(client.url!), reject);
        },
        onError: reject,
      });
      client.start();
    });
    const offsets: number[] = [];
    const resumed = await upload({ uploadUrl, onChunkComplete: (_size, sent) => void offsets.push(sent) });
    expect(offsets).toEqual([3 * PART, 4 * PART, 5 * PART]);
    await resumed.abort(true);
    expect((await head(uploadUrl.split("/").pop()!)).status).toBe(410);
  });
});
