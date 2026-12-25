import { defineConfig } from "tsdown";

export default defineConfig({
  entry: [
    ...["index", "s3", "gcs", "azure", "dropbox", "disk", "postgres", "mysql", "sqlite", "mongodb", "redis"],
    ...["node", "fastify", "client", "react", "vue", "svelte", "solid", "testing", "cli"],
  ].map((name) => `src/${name}.ts`),
  platform: "neutral",
  deps: { neverBundle: [/^node:/] },
  dts: true,
  fixedExtension: false,
});
