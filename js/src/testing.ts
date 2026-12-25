import type { Part, State, Store, UploadRow } from "./store.ts";

/** Keeps files in memory. `objects` holds the finished ones by key. */
export function memoryStore(): Store & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  const pending = new Map<string, Map<number, Uint8Array>>();

  return {
    objects,
    async create() {
      const id = crypto.randomUUID();
      pending.set(id, new Map());

      return id;
    },
    async putPart(_key, multipartId, number, body) {
      const parts = pending.get(multipartId);

      if (!parts) throw new Error("No such multipart upload");

      parts.set(number, body.slice());

      return `"${number}"`;
    },
    async complete(key, multipartId, parts: Part[]) {
      const stored = pending.get(multipartId);

      if (!stored) return;

      objects.set(key, new Uint8Array(await new Blob(parts.map((p) => stored.get(p.number)! as BlobPart)).arrayBuffer()));
      pending.delete(multipartId);
    },
    async size(key) {
      return objects.get(key)?.length ?? null;
    },
    async abort(_key, multipartId) {
      pending.delete(multipartId);
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/** Keeps upload state in memory, for tests and one-process demos. */
export function memoryState(): State {
  interface Entry {
    row: UploadRow;
    token?: string;
    expires: number;
    release: boolean;
    updated: number;
  }
  const entries = new Map<string, Entry>();
  const held = (id: string, token: string) => {
    const entry = entries.get(id);

    return entry?.token === token ? entry : undefined;
  };

  const take = (entry: Entry | undefined, token: string) => {
    if (!entry || entry.row.status !== "uploading" || (entry.token && entry.expires >= Date.now())) return undefined;

    Object.assign(entry, { token, expires: Date.now() + 15_000, release: false });

    return structuredClone(entry.row);
  };

  const change = (id: string, token: string, changes: Partial<UploadRow>, unlock: boolean) => {
    const entry = held(id, token);

    if (!entry) return false;

    Object.assign(entry.row, changes);
    entry.updated = Date.now();

    if (unlock) entry.token = undefined;

    return true;
  };

  return {
    async insert(upload) {
      const row: UploadRow = { ...structuredClone(upload), storedBytes: 0, parts: [], status: "uploading", result: null, failureReason: null };
      entries.set(upload.id, { row, expires: 0, release: false, updated: Date.now() });
    },
    async get(id) {
      return structuredClone(entries.get(id)?.row);
    },
    async delete(id) {
      entries.delete(id);
    },
    async lock(id, token) {
      const row = take(entries.get(id), token);

      if (row) entries.get(id)!.updated = Date.now();

      return row;
    },
    async lockStale(token, afterId, olderThanSeconds) {
      for (const [id, entry] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const seconds = entry.row.storedBytes === entry.row.size ? Math.min(60, olderThanSeconds) : olderThanSeconds;

        if (id <= afterId || entry.updated >= Date.now() - seconds * 1000) continue;

        const row = take(entry, token);

        if (row) return row;
      }

      return undefined;
    },
    async requestRelease(id) {
      const entry = entries.get(id);

      if (entry?.token) entry.release = true;
    },
    async renew(id, token) {
      const entry = held(id, token);

      if (entry) entry.expires = Date.now() + 15_000;

      return entry?.release;
    },
    async savePart(id, token, storedBytes, part) {
      return change(id, token, { storedBytes, parts: [...(entries.get(id)?.row.parts ?? []), part] }, false);
    },
    async markStored(id, token, result) {
      return change(id, token, { status: "stored", result }, true);
    },
    async markFailed(id, token, reason) {
      return change(id, token, { status: "failed", failureReason: reason }, true);
    },
    async markExpired(id, token, olderThanSeconds) {
      if ((held(id, token)?.updated ?? Infinity) >= Date.now() - olderThanSeconds * 1000) return false;

      return change(id, token, { status: "failed", failureReason: "expired" }, true);
    },
    async unlock(id, token) {
      const entry = held(id, token);

      if (entry) entry.token = undefined;
    },
  };
}
