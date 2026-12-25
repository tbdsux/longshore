import { expect, onTestFinished, test, vi } from "vitest";
import { typeAllowed } from "../src/detect.ts";
import { createLongshore, route } from "../src/index.ts";
import { memoryState, memoryStore } from "../src/testing.ts";
import { createServer, MB, video } from "./setup.ts";

const base = { maxSize: "1MB", types: ["image/png"], authorize: "public", onStored: () => {} } as const;
const build = (changes: object, name = "a") =>
  createLongshore({ basePath: "/", store: memoryStore(), state: memoryState(), routes: { [name]: { ...base, ...changes } as any } });

test.each([
  ["authorize", { authorize: undefined }],
  ["onStored", { onStored: undefined }],
  ["types", { types: [] }],
  ["maxSize", { maxSize: "5 apples" }],
  ["maxSize", { maxSize: 0 }],
  ["80 GB", { maxSize: "81GB" }],
])("a route with a bad %s fails at startup", (problem, changes) => {
  expect(() => build(changes)).toThrow(problem);
});

test("a route name that can't be part of a key fails at startup", () => {
  expect(() => build({}, "a/b")).toThrow("name");
});

test.each([0, -1, NaN])("a maxConcurrent of %d fails at startup", (maxConcurrent) => {
  expect(() => createLongshore({ basePath: "/", store: memoryStore(), state: memoryState(), routes: {}, maxConcurrent })).toThrow("maxConcurrent");
});

test("stops reading a refused body after 64 MB", async () => {
  let sent = 0;
  const cancelled = await new Promise<boolean>((done) => {
    const body = new ReadableStream({
      pull(controller) {
        if (++sent <= 100) return controller.enqueue(new Uint8Array(MB));

        controller.close();
        done(false);
      },
      cancel: () => done(true),
    });
    void build({}).handler(new Request("http://test/", { method: "POST", body, duplex: "half" } as RequestInit));
  });
  expect(cancelled).toBe(true);
  expect(sent).toBeGreaterThanOrEqual(64);
});

test("a slow database gets one lock renewal at a time", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const state = memoryState();
  const renew = vi.spyOn(state, "renew").mockImplementation(() => new Promise(() => {}));
  let finish = () => {};

  const onStored = () => new Promise<void>((done) => (finish = done));
  const uploads = createLongshore({ basePath: "/", store: memoryStore(), state, routes: { a: { ...base, types: ["text/plain"], onStored } } });
  const headers = { "Tus-Resumable": "1.0.0", "X-Longshore": "1", "Content-Type": "application/offset+octet-stream", "Upload-Length": "1", "Upload-Metadata": `route ${btoa("a")},filetype ${btoa("text/plain")}` };
  const created = await uploads.handler(new Request("http://test/", { method: "POST", headers, body: "x" }));
  const finished = uploads.handler(new Request(`http://test${created.headers.get("location")}/finish`, { method: "POST", headers: { "X-Longshore": "1" } }));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(renew).toHaveBeenCalledTimes(1);
  finish();
  expect((await finished).status).toBe(200);
});

test("a handler can be mounted at the root", async () => {
  const res = await build({}).handler(new Request("http://test/"));
  expect(await res.json()).toEqual({ routes: { a: { maxSize: 1024 * 1024, types: ["image/png"] } } });
});

test("an authorize that returns no owner is refused", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  for (const result of [undefined, {}, { owner: undefined }, { owner: "" }]) {
    const res = await build({ authorize: () => result }).handler(
      new Request("http://test/", {
        method: "POST",
        headers: { "Tus-Resumable": "1.0.0", "Upload-Length": "5", "Upload-Metadata": `route ${btoa("a")},filetype ${btoa("image/png")}` },
      }),
    );
    expect(res.status).toBe(403);
  }

  expect(error).toHaveBeenCalledTimes(4);
});

test("cleanup finishes complete uploads with input parsed by the schema", async () => {
  const server = createServer();
  const body = new Uint8Array(await video(1000).arrayBuffer());
  const metadata = { route: "video", filetype: "video/mp4", input: '{"projectId":"p","due":"2026-12-25"}' };
  const created = await server.uploads().handler(
    new Request("http://test/api/upload", {
      method: "POST",
      headers: {
        "Tus-Resumable": "1.0.0", Authorization: "alice", "Upload-Length": "1000", "Content-Type": "application/offset+octet-stream",
        "Upload-Metadata": Object.entries(metadata).map(([key, value]) => `${key} ${btoa(value)}`).join(","),
      },
      body,
    }),
  );
  expect(created.status).toBe(201);
  expect(await server.uploads().cleanup({ olderThan: "1h" })).toEqual({ finished: 0, expired: 0 });
  await new Promise((done) => setTimeout(done, 5));
  expect(await server.uploads().cleanup({ olderThan: "0m" })).toEqual({ finished: 1, expired: 0 });
  const finished = await server.uploads().handler(
    new Request(`http://test${created.headers.get("location")}/finish`, { method: "POST", headers: { "X-Longshore": "1", Authorization: "alice" } }),
  );
  expect(((await finished.json()) as any).data.due).toBe("2026-12-25T00:00:00.000Z");
  await expect(server.uploads().cleanup({ olderThan: "soon" as "1h" })).rejects.toThrow("olderThan");
});

const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));
test.each([
  ["jpeg", bytes([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg", true],
  ["webp", bytes("RIFF1234WEBP"), "image/webp", true],
  ["wav is not webp", bytes("RIFF1234WAVE"), "image/webp", false],
  ["quicktime", bytes("\0\0\0\x14ftypqt  "), "video/quicktime", true],
  ["quicktime is not mp4", bytes("\0\0\0\x14ftypqt  "), "video/mp4", false],
  ["webm", bytes([0x1a, 0x45, 0xdf, 0xa3], "xxxxwebm"), "video/webm", true],
  ["matroska is not webm", bytes([0x1a, 0x45, 0xdf, 0xa3], "xxxxmatroska"), "video/webm", false],
  ["text that starts like a QuickTime atom", bytes("The free software"), "text/plain", true],
  ["quicktime that starts with free space", bytes([0, 0, 4, 0], "free"), "video/quicktime", true],
  ["quicktime that starts with a large mdat", bytes([0x31, 0x32, 0x33, 0x34], "mdat"), "video/quicktime", true],
  ["docx", bytes([0x50, 0x4b, 3, 4], "....\0word/document.xml"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", true],
  ["docx with a large preview first", bytes([0x50, 0x4b, 3, 4], ".".repeat(26), "[Content_Types].xml", "x".repeat(9000), "word/document.xml"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", true],
  ["a zip with an office file in it", bytes([0x50, 0x4b, 3, 4], ".".repeat(26), "a.txt", "x".repeat(9000), "word/document.xml"), "application/zip", true],
  ["a zip with a folder that ends in word", bytes([0x50, 0x4b, 3, 4], "....\0password/notes.txt"), "application/zip", true],
  ["a zip with a folder that ends in xl", bytes([0x50, 0x4b, 3, 4], "....\0xxl/photo.png"), "application/zip", true],
  ["a marker past 1 MB is not seen", bytes([0x50, 0x4b, 3, 4], ".".repeat(26), "[Content_Types].xml", "x".repeat(MB), "word/document"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", false],
  ["a zip of a folder called word", bytes([0x50, 0x4b, 3, 4], "....\0word/notes.txt"), "application/zip", true],
  ["a zip isn't docx", bytes([0x50, 0x4b, 3, 4], "....\0notes.txt"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", false],
  ["icon", bytes([0, 0, 1, 0, 1, 0, 16, 16, 0, 0]), "image/x-icon", true],
  ["quicktime whose first atom has the size of an icon's signature", bytes([0, 0, 1, 0], "free"), "video/quicktime", true],
  ["csv has no signature", bytes("a,b\n1,2"), "text/csv", true],
  ["csv with mdat where QuickTime has it", bytes("col,mdate,val"), "text/csv", true],
  ["csv with ftyp where MP4 has it", bytes("abc,ftype,val"), "text/csv", true],
  ["csv that starts like an MP3", bytes("ID3,name"), "text/csv", true],
  ["mp3", bytes("ID3\x04\0"), "audio/mpeg", true],
  ["quicktime that starts with a large mdat is not mp4", bytes([0x31, 0x32, 0x33, 0x34], "mdat"), "video/mp4", false],
  ["html claiming to be png", bytes("<html>"), "image/png", false],
  ["exe-like bytes claiming to be mp4", bytes("MZ"), "video/mp4", false],
])("detects types: %s", (_name, head, declared, allowed) => {
  expect(typeAllowed(head, declared, [declared])).toBe(allowed);
});

test("route() keeps its config as is", () => {
  const config = { ...base, types: ["image/png"], onStored: () => 1 };
  expect(route(config)).toBe(config);
});
