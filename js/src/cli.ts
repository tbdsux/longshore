#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { generate } from "./generate.ts";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { out: { type: "string", short: "o" } } });
  const [command, input, ...rest] = positionals;

  if (command !== "generate" || !input || !values.out || rest.length) {
    throw new Error("usage: longshore generate <longshore.json> --out <file.ts>");
  }

  writeFileSync(values.out, generate(JSON.parse(readFileSync(input, "utf8"))));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
