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
    };

export function markdownContentHtml(content: MarkdownContent): string {
  return typeof content === "string" ? content : content.html;
}
