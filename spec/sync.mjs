// Copies the shared queries, Redis script and signatures into each package, and the protocol into the docs. CI fails if a
// copy is out of date. The js package copies its schemas and LICENSE when it is packed.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (name) => readFileSync(new URL(`spec/${name}`, root), "utf8");

for (const dir of ["python/longshore_py/spec/", "go/internal/spec/", "rust/src/spec/"]) {
  mkdirSync(new URL(dir, root), { recursive: true });

  for (const file of ["queries.sql", "queries.mysql.sql", "queries.sqlite.sql", "mongodb.json", "redis.lua", "signatures.json"]) {
    copyFileSync(new URL(`spec/${file}`, root), new URL(dir + file, root));
  }
}

for (const file of ["schema.sql", "schema.mysql.sql", "schema.sqlite.sql"]) {
  copyFileSync(new URL(`spec/${file}`, root), new URL(`rust/${file}`, root));
}

for (const dir of ["python/", "rust/"]) copyFileSync(new URL("LICENSE", root), new URL(`${dir}LICENSE`, root));

const queries = (file) =>
  JSON.stringify(Object.fromEntries([...read(file).matchAll(/^-- name: (\w+)\n([^;]+)/gm)].map(([, name, sql]) => [name, sql.trim()])), null, 2);
writeFileSync(
  new URL("js/src/spec.gen.ts", root),
  `// Generated from spec/ by spec/sync.mjs. Do not edit.
export const queries = ${queries("queries.sql")};

export const mysqlQueries: Record<string, string> = ${queries("queries.mysql.sql")};

export const sqliteQueries: Record<string, string> = ${queries("queries.sqlite.sql")};

interface Operation {
  filter: object;
  update?: object;
  upsert?: boolean;
  delete?: boolean;
  sort?: object;
  columns?: string[];
}

export const mongodbOperations: Record<string, Operation> = ${read("mongodb.json").trim()};

export const redisScript = ${JSON.stringify(read("redis.lua"))};

export const signatures: { types: string[]; match: { offset?: number; within?: number; hex: string }[]; weak?: boolean }[] = ${read("signatures.json").trim()};
`,
);

writeFileSync(
  new URL("docs/src/content/docs/reference/protocol.md", root),
  `---
title: Protocol
description: Every request, error code and retry rule that Longshore servers and clients follow.
editUrl: https://github.com/tbdsux/longshore/edit/main/spec/protocol.md
---

${read("protocol.md").replace(/^# .*\n+/, "")}`,
);
