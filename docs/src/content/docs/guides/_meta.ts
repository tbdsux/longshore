import { defineMeta } from "@docpine/kit";

export default defineMeta({
  order: [
    "routes",
    "authorization",
    "hooks",
    "storage",
    "client",
    "progress",
    "types",
    "cleanup",
    "testing",
    "deploy",
    "reverse-proxies",
    "troubleshooting",
  ],
});
