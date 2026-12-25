import { queries } from "./spec.gen.ts";
import { createState } from "./state.ts";
import type { State } from "./store.ts";

/** Anything with `pg`'s query method, such as a `pg.Pool`. */
export interface Queryable {
  query(sql: string, values: unknown[]): Promise<{ rows: any[] }>;
}

/** Keeps upload progress and locks in Postgres. The table is in `schema.sql`. */
export function postgres(pool: Queryable): State {
  return createState(async (name, ...values) => {
    const { rows } = await pool.query(queries[name as keyof typeof queries], values);

    return rows[0] && Object.values(rows[0]);
  });
}
