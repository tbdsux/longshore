import { createElement } from "react";
// @ts-ignore: its types are not installed.
import { renderToString } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { createUploadHook, type UseUpload } from "../src/react.ts";
import { createServer, installStorage, installXhr, MB, type Uploads, video } from "./setup.ts";

afterEach(() => void vi.unstubAllGlobals());

test("cancel ends every upload that the hook still runs", async () => {
  const server = createServer();
  installStorage();
  const calls = installXhr(server.uploads(), ({ method }) => (method === "PATCH" ? new Promise<void>(() => {}) : undefined));
  const useUpload = createUploadHook<Uploads>({ endpoint: "/api/upload", headers: { Authorization: "alice" } });
  let hook!: UseUpload<{ input: { projectId: string }; output: unknown }>;
  // Rendering to a string is enough to get the functions.
  renderToString(createElement(() => ((hook = useUpload("video")), null)));

  const uploads = ["a.mp4", "b.mp4"].map((name) => hook.upload(video(9 * MB, name), { projectId: "p" }));
  await vi.waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2));
  hook.cancel();

  for (const upload of uploads) await expect(upload).rejects.toMatchObject({ code: "cancelled" });

  await vi.waitFor(() => expect(server.calls.filter((c) => c === "failed:cancelled")).toHaveLength(2));
});
