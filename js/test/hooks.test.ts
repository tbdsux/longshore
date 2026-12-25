import { get } from "svelte/store";
import { afterEach, expect, test, vi } from "vitest";
import * as solid from "../src/solid.ts";
import * as svelte from "../src/svelte.ts";
import * as vue from "../src/vue.ts";
import { createServer, installStorage, installXhr, MB, type Uploads, video } from "./setup.ts";

afterEach(() => void vi.unstubAllGlobals());

const options = { endpoint: "/api/upload", headers: { Authorization: "alice" } };

// React's state needs a browser to change, so react.test.ts only covers its functions.
const frameworks = {
  vue() {
    const hook = vue.createUploadHook<Uploads>(options)("video");

    return { ...hook, read: () => ({ status: hook.status.value, progress: hook.progress.value, error: hook.error.value }) };
  },
  svelte() {
    const hook = svelte.createUploadHook<Uploads>(options)("video");

    return { ...hook, read: () => ({ status: get(hook.status), progress: get(hook.progress), error: get(hook.error) }) };
  },
  solid() {
    const hook = solid.createUploadHook<Uploads>(options)("video");

    return { ...hook, read: () => ({ status: hook.status(), progress: hook.progress(), error: hook.error() }) };
  },
};

for (const [name, setup] of Object.entries(frameworks)) {
  test(`${name}: shows the state of an upload, and clears an old error`, async () => {
    const server = createServer();
    installStorage();
    installXhr(server.uploads());
    const { upload, read } = setup();
    expect(read()).toEqual({ status: "idle", progress: 0, error: null });

    await expect(upload(video(101 * MB), { projectId: "p" })).rejects.toMatchObject({ code: "too_large" });
    expect(read()).toMatchObject({ status: "error", error: { code: "too_large" } });

    const result = upload(video(9 * MB), { projectId: "p" });
    expect(read()).toEqual({ status: "uploading", progress: 0, error: null });
    expect(await result).toMatchObject({ size: 9 * MB });
    expect(read()).toEqual({ status: "done", progress: 1, error: null });
  });

  test(`${name}: only the newest upload changes the state, and cancel ends them all`, async () => {
    const server = createServer();
    installStorage();
    const calls = installXhr(server.uploads(), ({ method }) => (method === "PATCH" ? new Promise<void>(() => {}) : undefined));
    const { upload, pause, resume, cancel, read } = setup();

    const older = upload(video(9 * MB, "a.mp4"), { projectId: "p" });
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1));
    const failed = upload(video(101 * MB), { projectId: "p" });
    await expect(failed).rejects.toMatchObject({ code: "too_large" });

    // These still reach the older upload, but it no longer shows.
    pause();
    resume();
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2));
    expect(read()).toMatchObject({ status: "error", error: { code: "too_large" } });
    cancel();
    await expect(older).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(server.calls).toContain("failed:cancelled"));
  });
}
