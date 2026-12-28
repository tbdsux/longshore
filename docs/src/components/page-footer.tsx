import { PageFooter as DocsPageFooter, type PageFooterProps } from "@docpine/ui/page-footer";

/** Docpine's footer. The protocol page is a copy made by spec/sync.mjs, so its edit link goes to the original. */
export function PageFooter({ editUrl, ...props }: PageFooterProps) {
  return <DocsPageFooter {...props} editUrl={editUrl?.replace("docs/src/content/docs/reference/protocol.md", "spec/protocol.md")} />;
}
