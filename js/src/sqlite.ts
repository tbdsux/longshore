import { sqliteQueries } from "./spec.gen.ts";
import { createState, positional } from "./state.ts";
import type { State } from "./store.ts";

/**
 * The part of `DatabaseSync` from `node:sqlite` that Longshore uses. `get` returns the first row as an object with its
 * columns in order, or nothing. It can also return a promise.
 */
export interface SqliteDatabase {
  prepare(sql: string): { get(...values: any[]): unknown };
}

/** Keeps upload progress and locks in SQLite. The table is in `schema.sqlite.sql`. */
export function sqlite(db: SqliteDatabase): State {
  return createState(async (name, ...values) => {
    const { sql, used } = positional(sqliteQueries[name]!, values);
    const row = await db.prepare(sql).get(...used);

    return row ? Object.values(row) : undefined;
  });
}
