export type MarkdownContent =
  | string
  | {
      readonly html: string;
      readonly fragment: DocumentFragment;
      readonly rows?: { base: string; marker: string; retained: string; tail: MarkdownContent };
    };

export function markdownContentHtml(content: MarkdownContent): string {
  return typeof content === "string" ? content : content.html;
}
