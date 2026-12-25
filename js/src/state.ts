import type { State, UploadRow } from "./store.ts";

/** Runs a query of spec/queries.sql in some database. Returns the columns of its row, or undefined if there is none. */
type Run = (name: string, ...values: (string | number | null)[]) => Promise<unknown[] | undefined>;

function toRow(columns: any[] | undefined): UploadRow | undefined {
  if (!columns) return undefined;

  const [id, route, key, owner, input, fileName, contentType, size, storedBytes, multipartId, parts, status, result, failureReason] = columns;

  return {
    id, route, key, owner, fileName, contentType, multipartId, status, failureReason,
    input: JSON.parse(input),
    size: Number(size),
    storedBytes: Number(storedBytes),
    parts: JSON.parse(parts),
    result: result === null ? null : JSON.parse(result),
  };
}

/** Replaces each `$1` with the `?` that MySQL and SQLite know, and returns the values in that order. */
export function positional(query: string, values: unknown[]): { sql: string; used: unknown[] } {
  const used: unknown[] = [];
  const sql = query.replace(/\$(\d)/g, (_, number) => {
    used.push(values[number - 1]);

    return "?";
  });

  return { sql, used };
}

export function createState(run: Run): State {
  return {
    async insert(u) {
      await run("insert", u.id, u.route, u.key, u.owner, JSON.stringify(u.input), u.contentType, u.size, u.multipartId, u.fileName);
    },
    get: async (id) => toRow(await run("get", id)),
    async delete(id) {
      await run("delete", id);
    },
    lock: async (id, token) => toRow(await run("lock", id, token)),
    lockStale: async (token, afterId, seconds) => toRow(await run("lock_stale", token, afterId, seconds)),
    async requestRelease(id) {
      await run("request_release", id);
    },
    async renew(id, token) {
      const row = await run("renew", id, token);

      // Some databases have booleans. The others have 0 and 1.
      return row && Number(row[0]) === 1;
    },
    savePart: async (id, token, bytes, part) => !!(await run("save_part", id, token, bytes, JSON.stringify([part]))),
    markStored: async (id, token, result) => !!(await run("mark_stored", id, token, JSON.stringify(result))),
    markFailed: async (id, token, reason) => !!(await run("mark_failed", id, token, reason)),
    markExpired: async (id, token, seconds) => !!(await run("mark_expired", id, token, seconds)),
    async unlock(id, token) {
      await run("unlock", id, token);
    },
  };
}
