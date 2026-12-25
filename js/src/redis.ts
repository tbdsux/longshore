import { redisScript } from "./spec.gen.ts";
import { createState } from "./state.ts";
import type { State } from "./store.ts";

/** Anything with the eval method of `ioredis`, which works with Redis and Valkey. */
export interface RedisClient {
  eval(script: string, keyCount: number, ...keysAndArgs: string[]): Promise<unknown>;
}

const UNFINISHED = "{longshore}:unfinished";
const keyOf = (id: string) => `{longshore}:upload:${id}`;

/** Keeps upload progress and locks in Redis or Valkey. */
export function redis(client: RedisClient): State {
  const run = async (keys: string[], ...args: (string | number | null)[]) => {
    const row = await client.eval(redisScript, keys.length, ...keys, ...args.filter((arg) => arg !== null).map(String));

    return (row ?? undefined) as string[] | undefined;
  };

  return createState(async (name, ...values) => {
    if (name !== "lock_stale") return run([keyOf(String(values[0])), UNFINISHED], name, ...values);

    // Redis does nothing else while a script runs, so each run only looks at some of the uploads.
    for (let after = String(values[1]); ; ) {
      const ids = (await run([UNFINISHED], "unfinished", after)) ?? [];

      if (!ids.length) return undefined;

      const row = await run(ids.map(keyOf), name, ...values);

      if (row) return row;

      after = ids.at(-1)!;
    }
  });
}
