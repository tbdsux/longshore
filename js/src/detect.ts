import { signatures } from "./spec.gen.ts";

const rules = signatures.map((rule) => ({
  types: rule.types,
  match: rule.match.map((m) => ({ ...m, bytes: Buffer.from(m.hex, "hex") })),
}));

/** Applies the type rules in spec/protocol.md to the start of a file. */
export function typeAllowed(head: Uint8Array, declared: string, allowed: string[]): boolean {
  const bytes = Buffer.from(head.buffer, head.byteOffset, head.length);
  const rule = rules.find((r) =>
    r.match.every((m) =>
      m.within === undefined
        ? bytes.subarray(m.offset, m.offset! + m.bytes.length).equals(m.bytes)
        : bytes.subarray(0, m.within).includes(m.bytes),
    ),
  );

  if (rule) return rule.types.some((type) => allowed.includes(type));

  return !rules.some((r) => r.types.includes(declared));
}
