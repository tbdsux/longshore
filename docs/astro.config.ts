import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import { codeThemes } from "./src/code-themes.ts";

const repo = "https://github.com/tbdsux/longshore";

// Wide tables scroll sideways on small screens. Without a tab stop, some browsers can't scroll them from the keyboard.
const scrollableTables = `
  const watch = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (target.scrollWidth > target.clientWidth) target.tabIndex = 0;
      else target.removeAttribute("tabindex");
    }
  });
  for (const table of document.querySelectorAll(".sl-markdown-content table")) watch.observe(table);
`;

export default defineConfig({
  site: "https://longshore.tbdh.dev",
  integrations: [
    starlight({
      title: "Longshore",
      description: "Typed, resumable uploads through your own server, for TypeScript, Python, Go and Rust.",
      logo: { src: "./src/assets/logo.svg", alt: "" },
      favicon: "/favicon.svg",
      head: [{ tag: "script", attrs: { type: "module" }, content: scrollableTables }],
      social: [{ icon: "github", label: "GitHub", href: repo }],
      editLink: { baseUrl: `${repo}/edit/main/docs/` },
      customCss: [
        "@fontsource-variable/archivo/wdth.css",
        "@fontsource-variable/atkinson-hyperlegible-next",
        "@fontsource-variable/atkinson-hyperlegible-mono",
        "./src/styles/theme.css",
      ],
      components: { Hero: "./src/components/Hero.astro", Search: "./src/components/Search.astro" },
      expressiveCode: {
        themes: codeThemes,
        defaultProps: { overridesByLang: { bash: { frame: "none" } } },
        styleOverrides: {
          borderRadius: "3px",
          borderColor: "var(--sl-color-hairline-light)",
          codeFontFamily: "var(--__sl-font-mono)",
          uiFontFamily: "var(--__sl-font)",
          codeFontSize: "0.875rem",
          codeLineHeight: "1.6",
          frames: { shadowColor: "transparent", editorActiveTabIndicatorTopColor: "var(--sl-color-accent)" },
        },
      },
      plugins: [starlightLinksValidator()],
      sidebar: [
        { label: "Start here", items: ["start/quickstart", "start/how-it-works"] },
        {
          label: "Guides",
          items: [
            "guides/routes",
            "guides/authorization",
            "guides/hooks",
            "guides/storage",
            "guides/client",
            "guides/progress",
            "guides/types",
            "guides/cleanup",
            "guides/testing",
            "guides/deploy",
            "guides/reverse-proxies",
            "guides/troubleshooting",
          ],
        },
        { label: "Servers", items: ["servers/typescript", "servers/python", "servers/go", "servers/rust"] },
        { label: "Reference", items: ["reference/protocol", "reference/database", "reference/examples"] },
      ],
    }),
  ],
});
