import type { Readable } from "svelte/store";
import { expectTypeOf, test } from "vitest";
import type { Ref } from "vue";
import { z } from "zod";
import { createUploadClient, type UploadStatus, type UploadTypes } from "../src/client.ts";
import { createLongshore, route } from "../src/index.ts";
import { createUploadHook } from "../src/react.ts";
import * as solid from "../src/solid.ts";
import * as svelte from "../src/svelte.ts";
import { memoryState, memoryStore } from "../src/testing.ts";
import * as vue from "../src/vue.ts";

const uploads = createLongshore({
  basePath: "/api/upload",
  store: memoryStore(),
  state: memoryState(),
  routes: {
    video: route({
      maxSize: "500MB",
      types: ["video/mp4"],
      input: z.object({ projectId: z.string(), due: z.coerce.date<string>() }),
      authorize: ({ input }) => {
        expectTypeOf(input).toEqualTypeOf<{ projectId: string; due: Date }>();

        return { owner: "a" };
      },
      onStored: async ({ uploadId, input }) => {
        expectTypeOf(input.due).toEqualTypeOf<Date>();

        return { fileId: uploadId, at: new Date(), tags: ["a"] };
      },
    }),
    avatar: route({ maxSize: 5, types: ["image/png"], authorize: "public", onStored: () => {} }),
  },
});
type Uploads = typeof uploads;
type Generated = UploadTypes<{ video: { input: { project_id: string }; output: { file_id: string } }; notes: { input: undefined; output: null } }>;

declare const file: File;
const useUpload = createUploadHook<Uploads>({ endpoint: "/" });
const client = createUploadClient<Uploads>({ endpoint: "/" });

test("results are typed as they look after JSON", () => {
  const { upload } = useUpload("video");
  expectTypeOf(upload(file, { projectId: "p", due: "2026-12-25" })).resolves.toEqualTypeOf<{ fileId: string; at: string; tags: string[] }>();
  expectTypeOf(client.upload("video", file, { projectId: "p", due: "2026-12-25" }).result).resolves.toEqualTypeOf<{ fileId: string; at: string; tags: string[] }>();
  expectTypeOf(useUpload("avatar").upload(file)).resolves.toEqualTypeOf<null>();
});

test("wrong route names and inputs don't compile", () => {
  // @ts-expect-error unknown route
  useUpload("vidio");
  // @ts-expect-error missing input
  useUpload("video").upload(file);
  // @ts-expect-error wrong field type
  useUpload("video").upload(file, { projectId: 5, due: "" });
  // @ts-expect-error unknown route
  client.upload("vidio", file);
  // @ts-expect-error missing input
  client.upload("video", file);
});

test("the other frameworks' hooks have the same types", () => {
  const hooks = {
    vue: vue.createUploadHook<Uploads>({ endpoint: "/" }),
    svelte: svelte.createUploadHook<Uploads>({ endpoint: "/" }),
    solid: solid.createUploadHook<Uploads>({ endpoint: "/" }),
  };
  expectTypeOf(hooks.vue("video").upload).toEqualTypeOf(useUpload("video").upload);
  expectTypeOf(hooks.svelte("video").upload).toEqualTypeOf(useUpload("video").upload);
  expectTypeOf(hooks.solid("video").upload).toEqualTypeOf(useUpload("video").upload);
  expectTypeOf(hooks.vue("video").status).toEqualTypeOf<Readonly<Ref<UploadStatus>>>();
  expectTypeOf(hooks.svelte("video").status).toEqualTypeOf<Readable<UploadStatus>>();
  expectTypeOf(hooks.solid("video").status).toEqualTypeOf<() => UploadStatus>();
  // @ts-expect-error unknown route
  hooks.vue("vidio");
  // @ts-expect-error unknown route
  hooks.svelte("vidio");
  // @ts-expect-error unknown route
  hooks.solid("vidio");
});

test("generated types work the same way", () => {
  const { upload } = createUploadHook<Generated>({ endpoint: "/" })("video");
  expectTypeOf(upload(file, { project_id: "p" })).resolves.toEqualTypeOf<{ file_id: string }>();
  // @ts-expect-error the field name comes from the server
  upload(file, { projectId: "p" });
  const notes = createUploadHook<Generated>({ endpoint: "/" })("notes").upload;
  notes(file);
  // @ts-expect-error the route has no input
  notes(file, { projectId: "p" });
});

test("authorize must return an owner", () => {
  // @ts-expect-error no owner
  route({ maxSize: 5, types: ["image/png"], authorize: () => ({ user: "a" }), onStored: () => {} });
});
