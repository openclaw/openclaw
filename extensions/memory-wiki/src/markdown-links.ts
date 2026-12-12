import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";

export const WIKI_RELATED_START_MARKER = "<!-- openclaw:wiki:related:start -->";
export const WIKI_RELATED_END_MARKER = "<!-- openclaw:wiki:related:end -->";

// An odd backslash run escapes the opening bracket; pairs leave a live link.
const OBSIDIAN_LINK_PATTERN = /(?<!\\)(?:\\\\)*\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
const RELATED_BLOCK_PATTERN = new RegExp(
  `${WIKI_RELATED_START_MARKER}[\\s\\S]*?${WIKI_RELATED_END_MARKER}`,
  "g",
);

function normalizeMarkdownLinkTarget(sourceRelativePath: string, target: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(sourceRelativePath), target));
}

// Link destinations are URLs: `plan%20notes.md` names `plan notes.md`.
function decodeMarkdownLinkPath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type MarkdownAstNode = {
  type?: string;
  url?: string;
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
  children?: MarkdownAstNode[];
};

function forEachLiteralRange(
  tree: MarkdownAstNode,
  visitRange: (start: number, end: number) => void,
  includeHtml = false,
): void {
  const visit = (node: MarkdownAstNode): void => {
    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      (includeHtml && node.type === "html")
    ) {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        visitRange(start, end);
      }
      return;
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  visit(tree);
}

export function forEachMarkdownCodeRange(
  markdown: string,
  visitRange: (start: number, end: number) => void,
): void {
  forEachLiteralRange(fromMarkdown(markdown), visitRange);
}

export function maskMarkdownCode(markdown: string, keepUnclosedFences = false): string {
  // An extra heading exposes fences that would swallow a local Notes slot.
  const source = keepUnclosedFences ? `${markdown}\n\n#` : markdown;
  return maskMarkdownLiteralRanges(markdown, fromMarkdown(source));
}

function maskMarkdownLiteralRanges(
  markdown: string,
  tree: MarkdownAstNode,
  includeHtml = false,
): string {
  const masked = markdown.split("");
  forEachLiteralRange(
    tree,
    (start, end) => {
      if (end > markdown.length) {
        return;
      }
      for (let index = start; index < end; index++) {
        if (masked[index] !== "\n" && masked[index] !== "\r") {
          masked[index] = " ";
        }
      }
    },
    includeHtml,
  );
  return masked.join("");
}

export function extractWikiLinks(markdown: string, sourceRelativePath: string): string[] {
  // Masking cannot add brackets, and both supported link forms require one.
  if (!markdown.includes("[")) {
    return [];
  }
  const withoutRelatedBlock = markdown.replace(RELATED_BLOCK_PATTERN, "");
  const tree = fromMarkdown(withoutRelatedBlock);
  const searchable = maskMarkdownLiteralRanges(withoutRelatedBlock, tree, true);
  const links: string[] = [];
  for (const match of searchable.matchAll(OBSIDIAN_LINK_PATTERN)) {
    const target = match[1]?.trim();
    if (target) {
      links.push(target);
    }
  }
  const visit = (node: MarkdownAstNode): void => {
    // Reference links remain outside the wiki's supported inline-link syntax.
    if (node.type === "link" || node.type === "image") {
      const rawTarget = node.url?.trim();
      if (
        rawTarget &&
        !rawTarget.startsWith("#") &&
        !rawTarget.startsWith("//") &&
        !/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)
      ) {
        const target = decodeMarkdownLinkPath(rawTarget.split("#")[0]?.split("?")[0] ?? "")
          .replace(/\\/g, "/")
          .trim();
        if (target) {
          links.push(normalizeMarkdownLinkTarget(sourceRelativePath, target));
        }
      }
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  visit(tree);
  return links;
}
