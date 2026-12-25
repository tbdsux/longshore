import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createUploadClient, UploadError, type UploadState } from "../src/client.ts";
import { type Call, createServer, installStorage, installXhr, MB, type Uploads, video } from "./setup.ts";

let server: ReturnType<typeof createServer>;
let saved: Map<string, string>;
const client = (options = {}) =>
  createUploadClient<Uploads>({ endpoint: "/api/upload/", headers: { Authorization: "alice" }, chunkSize: 8 * MB, ...options });
const summary = (calls: Call[]) => calls.map(({ method, path, size }) => `${method} ${path.replace(/[0-9a-f-]{36}/, ":id")} ${size / MB}`);

beforeEach(() => {
  server = createServer();
  saved = installStorage();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("sends a small file after it knows the upload's ID", async () => {
  const calls = installXhr(server.uploads());
  const states: UploadState[] = [];
  const { result } = client().upload("video", video(1000), { projectId: "p" }, (state) => states.push(state));
  expect(await result).toEqual({ fileId: expect.any(String), size: 1000 });
  expect(summary(calls)).toEqual(["GET  0", "POST  0", `PATCH /:id ${1000 / MB}`, "POST /:id/finish 0"]);
  expect([...new Set(states.map((s) => s.status))]).toEqual(["uploading", "finishing", "done"]);
  expect(states.at(-1)!.progress).toBe(1);
  expect(saved.size).toBe(0);
});

test("headers of the app can't break a chunk, however they are written", async () => {
  installXhr(server.uploads());
  const headers = { authorization: "alice", "content-type": "application/json", "tus-resumable": "0" };
  expect(await client({ headers }).upload("video", video(1000), { projectId: "p" }).result).toMatchObject({ size: 1000 });
});

test("the hook-failure test: onStored fails once and the client still gets the result", async () => {
  installXhr(server.uploads());
  server.failStored = 1;
  expect(await client().upload("video", video(1000), { projectId: "p" }).result).toMatchObject({ size: 1000 });
  expect(server.calls).toEqual(["start", "stored", "stored"]);
});

test("a lost create response never leads to a second onStored", async () => {
  let lost = false;
  installXhr(server.uploads(), ({ method }) => (method === "POST" && !lost ? ((lost = true), "after") : undefined));
  expect(await client().upload("video", video(1000), { projectId: "p" }).result).toMatchObject({ size: 1000 });
  await new Promise((done) => setTimeout(done, 5));
  expect(await server.uploads().cleanup({ olderThan: "0m" })).toEqual({ finished: 0, expired: 1 });
  expect(server.calls).toEqual(["start", "start", "stored", "failed:expired"]);
});

test.each(["cancel", "pause"] as const)("%s during create doesn't lose the upload", async (action) => {
  let answer = () => {};

  const calls = installXhr(server.uploads(), ({ method }) => (method === "POST" && !calls.some((c) => c.path) ? new Promise<void>((done) => (answer = done)) : undefined));
  const handle = client().upload("video", video(1000), { projectId: "p" });
  await vi.waitFor(() => expect(calls.length).toBe(2));
  handle[action]();

  if (action === "cancel") {
    // The caller doesn't wait for the server.
    await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
    answer();
    await vi.waitFor(() => expect(server.calls).toEqual(["start", "failed:cancelled"]));
    expect(handle.state).toEqual({ status: "idle", progress: 0 });
    expect(saved.size).toBe(0);
  } else {
    answer();
    await vi.waitFor(() => expect(saved.size).toBe(1));
    expect(handle.state.status).toBe("paused");
    handle.resume();
    await handle.result;
    expect(server.calls).toEqual(["start", "stored"]);
  }
});

test("a lost finish response does not run onStored again", async () => {
  let lost = false;
  installXhr(server.uploads(), ({ path }) => (path.endsWith("/finish") && !lost ? ((lost = true), "after") : undefined));
  expect(await client().upload("video", video(1000), { projectId: "p" }).result).toMatchObject({ size: 1000 });
  expect(server.calls).toEqual(["start", "stored"]);
});

test("asks for the offset after a failed chunk, whether or not it arrived", async () => {
  const drops = [undefined, "before", "after"] as const;
  let patches = 0;
  const calls = installXhr(server.uploads(), ({ method }) => (method === "PATCH" ? drops[patches++] : undefined));
  const file = video(20 * MB);
  await client().upload("video", file, { projectId: "p" }).result;
  expect(summary(calls)).toEqual([
    "GET  0", "POST  0", "PATCH /:id 8", "PATCH /:id 8", "HEAD /:id 0", "PATCH /:id 8", "HEAD /:id 0", "PATCH /:id 4", "POST /:id/finish 0",
  ]);
  const [stored] = server.store.objects.values();
  expect(Buffer.compare(stored!, new Uint8Array(await file.arrayBuffer()))).toBe(0);
});

test("resumes the same file after a page refresh, but not another file or input", async () => {
  let patches = 0;
  const calls = installXhr(server.uploads(), ({ method }) => (method === "PATCH" && ++patches === 2 ? new Promise<void>(() => {}) : undefined));
  void client().upload("video", video(20 * MB), { projectId: "p" });
  await vi.waitFor(() => expect(patches).toBe(2));

  calls.length = 0;
  await client().upload("video", video(20 * MB), { projectId: "p" }).result;
  expect(summary(calls)).toEqual(["GET  0", "HEAD /:id 0", "PATCH /:id 8", "PATCH /:id 4", "POST /:id/finish 0"]);

  calls.length = 0;
  await client().upload("video", video(1000, "b.mp4"), { projectId: "p" }).result;
  await client().upload("video", video(1000), { projectId: "q" }).result;
  expect(calls.filter((c) => c.method === "HEAD")).toEqual([]);
});

test("starts again when the upload it remembers has ended", async () => {
  let patches = 0;
  installXhr(server.uploads(), ({ method }) => (method === "PATCH" && ++patches === 2 ? new Promise<void>(() => {}) : undefined));
  void client().upload("video", video(20 * MB), { projectId: "p" });
  await vi.waitFor(() => expect(patches).toBe(2));
  const id = [...saved.values()][0]!;
  await server.uploads().handler(
    new Request(`http://test/api/upload/${id}`, { method: "DELETE", headers: { "Tus-Resumable": "1.0.0", Authorization: "alice" } }),
  );
  const { fileId } = await client().upload("video", video(20 * MB), { projectId: "p" }).result;
  expect(fileId).not.toBe(id);
});

test("pauses and resumes", async () => {
  const calls = installXhr(server.uploads());
  const handle = client().upload("video", video(20 * MB), { projectId: "p" }, (state) => {
    if (state.status === "uploading" && state.progress === 0.4 && !paused) {
      paused = true;
      handle.pause();
    }
  });
  let paused = false;
  await vi.waitFor(() => expect(handle.state.status).toBe("paused"));
  const before = calls.length;
  await new Promise((done) => setTimeout(done, 50));
  expect(calls.length).toBe(before);
  handle.resume();
  expect(await handle.result).toMatchObject({ size: 20 * MB });
});

test("cancel ends the upload on the server", async () => {
  installXhr(server.uploads());
  const handle = client().upload("video", video(20 * MB), { projectId: "p" }, (state) => {
    if (state.progress > 0) handle.cancel();
  });
  await expect(handle.result).rejects.toMatchObject({ code: "cancelled" });
  expect(handle.state).toEqual({ status: "idle", progress: 0 });
  await vi.waitFor(() => expect(server.calls).toEqual(["start", "failed:cancelled"]));
  expect(saved.size).toBe(0);
});

test("checks the file before sending it", async () => {
  const calls = installXhr(server.uploads());
  const upload = client();
  const input = { projectId: "p" };
  const png = new File(["x"], "a.png", { type: "image/png" });
  await expect(upload.upload("video", png, input).result).rejects.toMatchObject({ code: "type_not_allowed" });
  await expect(upload.upload("video", video(101 * MB), input).result).rejects.toMatchObject({ code: "too_large" });
  await expect(upload.upload("video", new File([], "a.mp4", { type: "video/mp4" }), input).result).rejects.toMatchObject({ code: "invalid_input" });
  await expect(upload.upload("nope" as "video", video(1000), input).result).rejects.toMatchObject({ code: "unknown_route" });
  expect(calls.map((c) => c.method)).toEqual(["GET"]);
});

test("stops at once on errors that a retry can't fix", async () => {
  const calls = installXhr(server.uploads());
  await expect(client({ headers: {} }).upload("video", video(1000), { projectId: "p" }).result).rejects.toMatchObject({ code: "unauthorized", status: 401 });
  expect(calls.length).toBe(2);
});

test("gives up after ten failures, and a later upload continues", async () => {
  vi.useFakeTimers();
  let down = false;
  const calls = installXhr(server.uploads(), ({ method }) => {
    if (method === "PATCH" && calls.length === 4) down = true;

    return down ? "before" : undefined;
  });
  const failed = expect(client().upload("video", video(20 * MB), { projectId: "p" }).result).rejects.toMatchObject({ code: "network" });
  await vi.advanceTimersByTimeAsync(60_000);
  await failed;
  expect(calls.length).toBe(4 + 9);
  down = false;
  const { result } = client().upload("video", video(20 * MB), { projectId: "p" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toMatchObject({ size: 20 * MB });
  expect(server.calls).toEqual(["start", "stored"]);
});

test("waits for the connection while offline, without giving up", async () => {
  vi.useFakeTimers();
  const network = Object.assign(new EventTarget(), { onLine: true });
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("addEventListener", network.addEventListener.bind(network));
  installXhr(server.uploads(), ({ method }) => {
    if (method === "PATCH" && network.onLine && !wasOffline) {
      wasOffline = true;
      network.onLine = false;
    }

    return network.onLine ? undefined : "before";
  });
  let wasOffline = false;
  const handle = client().upload("video", video(20 * MB), { projectId: "p" });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(handle.state.status).toBe("uploading");
  network.onLine = true;
  network.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(await handle.result).toMatchObject({ size: 20 * MB });
});

test("retries a request that stalls", async () => {
  vi.useFakeTimers();
  let patches = 0;
  installXhr(server.uploads(), ({ method }) => (method === "PATCH" && ++patches === 1 ? new Promise<void>(() => {}) : undefined));
  const { result } = client().upload("video", video(20 * MB), { projectId: "p" });
  await vi.advanceTimersByTimeAsync(62_000);
  expect(await result).toMatchObject({ size: 20 * MB });
});

test("works when the browser blocks storage", async () => {
  Object.defineProperty(globalThis, "localStorage", { get: () => { throw new Error("blocked"); }, configurable: true });
  installXhr(server.uploads());
  expect(await client().upload("video", video(1000), { projectId: "p" }).result).toMatchObject({ size: 1000 });
});

test("every failure is an UploadError, and a wrong endpoint isn't remembered", async () => {
  const page = { handler: async () => new Response("<html>") };
  installXhr(page as never);
  const upload = client();
  const { result } = upload.upload("video", video(1000), { projectId: "p" });
  await expect(result).rejects.toBeInstanceOf(UploadError);
  await expect(result).rejects.toMatchObject({ code: "network", message: expect.stringContaining("endpoint") });
  installXhr(server.uploads());
  expect(await upload.upload("video", video(1000), { projectId: "p" }).result).toMatchObject({ size: 1000 });

  const cause = new Error("no token");
  const failing = client({ headers: () => Promise.reject(cause) }).upload("video", video(1000), { projectId: "p" });
  await expect(failing.result).rejects.toMatchObject({ name: "UploadError", message: "no token", cause });
});

test("refuses an offset that is not a number", async () => {
  const uploads = server.uploads();
  const calls = installXhr({
    ...uploads,
    async handler(req) {
      const res = await uploads.handler(req);

      if (req.method === "PATCH") res.headers.set("Upload-Offset", "1000, 1000");

      return res;
    },
  });
  await expect(client().upload("video", video(1000), { projectId: "p" }).result).rejects.toMatchObject({ message: expect.stringContaining("Upload-Offset") });
  expect(calls.at(-1)!.method).toBe("PATCH");
});

test("forgets an upload that the server ended", async () => {
  installXhr(server.uploads());
  const fake = new File([new Uint8Array(1000)], "a.mp4", { type: "video/mp4" });
  await expect(client().upload("video", fake, { projectId: "p" }).result).rejects.toMatchObject({ code: "type_not_allowed" });
  expect(saved.size).toBe(0);
});

test("rejects chunk sizes the server would cut", () => {
  expect(() => client({ chunkSize: 5 * MB })).toThrow("multiple of 8 MB");
});
