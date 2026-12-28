import { defineConfig, type Plugin } from "@docpine/kit";

const repo = "https://github.com/tbdsux/longshore";

// Cloudflare Pages has each page at an address with a slash at the end, and would redirect Docpine's links there first.
const servePagesWithoutSlash: Plugin = {
  name: "serve-pages-without-slash",
  setup: ({ pages }) => ({
    files: {
      "/_redirects": () =>
        pages
          .filter(({ url }) => url !== "/")
          .map(({ url }) => `${url} ${url}/ 200\n`)
          .join(""),
    },
  }),
};

export default defineConfig({
  title: "Longshore",
  description: "Typed, resumable uploads through your own server, for TypeScript, Python, Go and Rust.",
  site: "https://longshore.tbdh.dev",
  content: "./src/content/docs",
  theme: "./src/styles/theme.css",
  components: {
    Callout: "./src/components/callout.tsx",
    Logo: "./src/components/logo.tsx",
    PageFooter: "./src/components/page-footer.tsx",
  },
  repo,
  editUrl: `${repo}/edit/main/docs/{path}`,
  links: [{ title: "Docs", href: "/start/quickstart", section: "/start" }],
  plugins: [servePagesWithoutSlash],
});
