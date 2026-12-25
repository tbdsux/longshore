import { expect, test } from "vitest";
import { generate } from "../src/generate.ts";

const typeOf = (input: object | boolean) =>
  generate({ longshore: 1, routes: { r: { input: input as object, output: true } } }).match(/input: (.*);\n {4}output/s)![1];

test.each([
  [{ type: "string" }, "string"],
  [{ type: "integer" }, "number"],
  [{ type: ["string", "null"] }, "string | null"],
  [{ enum: ["a", 1, null] }, '"a" | 1 | null'],
  [{ const: "x" }, '"x"'],
  [{ anyOf: [{ type: "integer" }, { type: "number" }, { type: "null" }] }, "number | null"],
  [{ type: "array", items: { type: ["string", "null"] } }, "(string | null)[]"],
  [{ type: "array", prefixItems: [{ type: "string" }, { type: "number" }] }, "[string, number]"],
  [{ type: "object" }, "Record<string, unknown>"],
  [{ type: "object", properties: {}, additionalProperties: false }, "Record<string, never>"],
  [{ type: "object", additionalProperties: { type: "integer" } }, "Record<string, number>"],
  [{ type: "object", properties: { a: { type: "string" }, "b-c": { type: "boolean" } }, required: ["a"] }, '{ a: string; "b-c"?: boolean }'],
  [{ allOf: [{ $ref: "#/$defs/A" }, { anyOf: [{ const: 1 }, { const: 2 }] }], $defs: { A: { type: "string" } } }, "string & (1 | 2)"],
  [{ $ref: "#/$defs/T", $defs: { T: { type: "object", properties: { next: { $ref: "#/$defs/T" } } } } }, "{ next?: unknown }"],
  [{ type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "integer" } }, "{ a?: string; [key: string]: unknown }"],
  [{ type: "array", items: { allOf: [] } }, "unknown[]"],
  [{}, "undefined"],
  [true, "unknown"],
])("%j", (schema, expected) => {
  expect(typeOf(schema)).toBe(expected);
});

test("writes a module with every route", () => {
  const video = { input: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] }, output: { type: "null" } };
  expect(generate({ longshore: 1, routes: { video, "my-notes": { input: {}, output: {} } } })).toMatchSnapshot();
});

test("refuses other files and broken references", () => {
  expect(() => generate({})).toThrow("schema file");
  expect(() => typeOf({ $ref: "#/$defs/Nope" })).toThrow("Missing $ref");
});
