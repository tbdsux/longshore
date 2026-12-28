import type { CalloutProps } from "@docpine/ui/callout";

const titles = { note: "Note", tip: "Tip", warning: "Warning", danger: "Danger" };

/** Docpine's callout, with a flag from theme.css instead of an icon. */
export function Callout({ type = "note", title = titles[type], children }: CalloutProps) {
  return (
    <aside className={`callout callout-${type}`}>
      <p className="callout-title">{title}</p>
      <div className="*:first:mt-0 *:last:mb-0">{children}</div>
    </aside>
  );
}
