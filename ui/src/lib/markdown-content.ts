export type MarkdownContent =
  | string
  | { readonly html: string; readonly fragment: DocumentFragment }
  | {
      readonly html: string;
      readonly fragment: undefined;
      readonly table: {
        base?: symbol;
        version: symbol;
        active: boolean;
        chunks: MarkdownContent[];
        full: () => MarkdownContent;
      };
    }
  | {
      readonly html: string;
      readonly fragment: undefined;
      readonly fence: {
        base?: symbol;
        version: symbol;
        delta: string;
        /** Changed chrome attributes by `data-markdown-key`; an undefined key is the block itself. */
        attributes: [key: string | undefined, name: string, value: string][];
        expandText?: string;
        full: () => MarkdownContent;
      };
    };

export function markdownContentHtml(content: MarkdownContent): string {
  return typeof content === "string" ? content : content.html;
}

export function sameMarkdownContent(before: MarkdownContent, next: MarkdownContent): boolean {
  if (
    typeof before !== "string" &&
    typeof next !== "string" &&
    "fence" in before &&
    "fence" in next
  ) {
    return before.fence.version === next.fence.version;
  }
  return markdownContentHtml(before) === markdownContentHtml(next);
}
