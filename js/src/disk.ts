import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PART_SIZE, type Store } from "./store.ts";

/** Stores files in a directory. With more than one server, it must be on a volume that all of them share. */
export function disk({ directory }: { directory: string }): Store {
  const path = (key: string) => join(directory, key);
  const ignoreMissing = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  };

  return {
    async create(key) {
      const unfinished = `${key}.part`;
      await mkdir(dirname(path(key)), { recursive: true });
      await writeFile(path(unfinished), "", { flag: "wx" });

      return unfinished;
    },
    async putPart(_key, multipartId, number, body) {
      const start = (number - 1) * PART_SIZE;
      const file = await open(path(multipartId), "r+");

      try {
        for (let done = 0; done < body.length; ) done += (await file.write(body, done, body.length - done, start + done)).bytesWritten;

        await file.sync();
      } finally {
        await file.close();
      }

      return "";
    },
    async complete(key, multipartId) {
      await rename(path(multipartId), path(key)).catch(ignoreMissing);
      // Makes the new name survive a power cut. Windows can't sync a directory.
      const parent = await open(dirname(path(key))).catch(() => undefined);
      await parent?.sync().catch(() => {});
      await parent?.close();
    },
    async size(key) {
      return (await stat(path(key)).catch(ignoreMissing))?.size ?? null;
    },
    async abort(_key, multipartId) {
      await rm(path(multipartId), { force: true });
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
  };
}
