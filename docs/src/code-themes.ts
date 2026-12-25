/** Code colors for light and dark, from the same running lights and signal flags as the rest of the site. */
interface Palette {
  background: string;
  text: string;
  quiet: string;
  keyword: string;
  string: string;
  name: string;
}

const theme = (type: "light" | "dark", p: Palette) => ({
  name: `longshore-${type}`,
  type,
  colors: {
    "editor.background": p.background,
    "editor.foreground": p.text,
    "editorGroupHeader.tabsBackground": p.background,
    "tab.activeBackground": p.background,
    "titleBar.activeBackground": p.background,
    "terminal.background": p.background,
    "terminal.foreground": p.text,
  },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: p.quiet } },
    {
      scope: ["keyword", "storage", "constant.language", "variable.language", "entity.name.tag", "support.type.primitive"],
      settings: { foreground: p.keyword },
    },
    { scope: ["keyword.operator", "punctuation", "meta.brace"], settings: { foreground: p.text } },
    { scope: ["string", "constant.other.symbol", "punctuation.definition.string"], settings: { foreground: p.string } },
    {
      scope: ["entity.name.function", "support.function", "entity.name.type", "entity.name.class", "support.class", "constant.numeric"],
      settings: { foreground: p.name },
    },
  ],
});

export const codeThemes = [
  theme("dark", { background: "#071d16", text: "#e8f2ee", quiet: "#8fb3a6", keyword: "#8fe6c4", string: "#a9cdf5", name: "#ffaaa8" }),
  theme("light", { background: "#f2f7f5", text: "#0b261e", quiet: "#4f6b61", keyword: "#00614f", string: "#0b4ea2", name: "#a81624" }),
];
