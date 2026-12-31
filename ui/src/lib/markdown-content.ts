export type MarkdownContentFence = {
  base?: symbol;
  version: symbol;
  delta: string;
  wrapperClass: string;
  hiddenLineCount: number;
  expandAriaLabel?: string;
  expandText?: string;
  copyPayload?: string;
  interactive: boolean;
  full: () => MarkdownContent;
};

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
      readonly fence: MarkdownContentFence;
    };

export function markdownContentHtml(content: MarkdownContent): string {
  return typeof content === "string" ? content : content.html;
}

export function hasMarkdownContent(content: MarkdownContent): boolean {
  if (typeof content === "string") {
    return content.length > 0;
  }
  if ("fence" in content) {
    return true;
  }
  return content.html.length > 0;
}

export function sameMarkdownContent(before: MarkdownContent, next: MarkdownContent): boolean {
  if (before === next) {
    return true;
  }
  if (typeof before !== "string" && typeof next !== "string") {
    if ("fence" in before && "fence" in next) {
      return before.fence.version === next.fence.version;
    }
    if ("table" in before && "table" in next) {
      return before.table.version === next.table.version;
    }
  }
  return markdownContentHtml(before) === markdownContentHtml(next);
}
