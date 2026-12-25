import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, onTestFinished, test } from "vitest";
import { disk } from "../src/disk.ts";
import { MB } from "./setup.ts";

test("disk keeps a file out of sight until it is complete", async () => {
  const directory = await mkdtemp(`${tmpdir()}/longshore-`);
  onTestFinished(() => rm(directory, { recursive: true }));
  const store = disk({ directory });
  const { signal } = new AbortController();
  const key = "uploads/video/a";

  const id = await store.create(key, "video/mp4");
  const first = new Uint8Array(8 * MB).fill(1);
  await store.putPart(key, id, 2, new Uint8Array(3).fill(9), signal);
  await store.putPart(key, id, 1, first, signal);
  await store.putPart(key, id, 2, new Uint8Array(3).fill(2), signal);
  expect(await store.size(key)).toBeNull();

  for (let i = 0; i < 2; i++) await store.complete(key, id, []);

  expect(await store.size(key)).toBe(8 * MB + 3);
  expect((await readFile(`${directory}/${key}`)).equals(Buffer.concat([first, Buffer.from([2, 2, 2])]))).toBe(true);

  await store.abort(key, id);
  expect(await store.size(key)).toBe(8 * MB + 3);

  for (let i = 0; i < 2; i++) await store.delete(key);

  expect(await store.size(key)).toBeNull();
  // A server that doesn't share the directory must not start a file in the middle.
  await expect(store.putPart(key, id, 2, first, signal)).rejects.toThrow("ENOENT");
});
