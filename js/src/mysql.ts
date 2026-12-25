import { mysqlQueries } from "./spec.gen.ts";
import { createState, positional } from "./state.ts";
import type { State } from "./store.ts";

/** Anything with the execute method of `mysql2/promise`, such as its pool. */
export interface MysqlPool {
  execute(sql: string, values: any[]): Promise<[any, ...unknown[]]>;
}

/** Keeps upload progress and locks in MySQL 8. The table is in `schema.mysql.sql`. */
export function mysql(pool: MysqlPool): State {
  const send = async (query: string, values: unknown[]) => {
    const { sql, used } = positional(query, values);

    return (await pool.execute(sql, used))[0];
  };

  return createState(async (name, ...values) => {
    const change = mysqlQueries[name];
    const read = mysqlQueries[`${name}_row`];

    if (change && !(await send(change, values)).affectedRows) return undefined;

    if (!read) return [];

    const [row] = await send(read, values);

    return row && Object.values(row);
  });
}
