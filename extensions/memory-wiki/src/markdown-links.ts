import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";

export const WIKI_RELATED_START_MARKER = "<!-- openclaw:wiki:related:start -->";
export const WIKI_RELATED_END_MARKER = "<!-- openclaw:wiki:related:end -->";

const OBSIDIAN_LINK_PATTERN = /(?<!\\)(?:\\\\)*\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
const RELATED_BLOCK_PATTERN = new RegExp(
  `${WIKI_RELATED_START_MARKER}[\\s\\S]*?${WIKI_RELATED_END_MARKER}`,
  "g",
);

function normalizeMarkdownLinkTarget(sourceRelativePath: string, target: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(sourceRelativePath), target));
}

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
  return extractWikiLinkTargets(markdown, sourceRelativePath).linkTargets;
}

export function extractWikiLinkTargets(markdown: string, sourceRelativePath: string) {
  const links: string[] = [];
  if (!markdown.includes("[")) {
    return { linkTargets: links };
  }
  const withoutRelatedBlock = markdown.replace(RELATED_BLOCK_PATTERN, "");
  const tree = fromMarkdown(withoutRelatedBlock);
  const searchable = maskMarkdownLiteralRanges(withoutRelatedBlock, tree, true);
  for (const match of searchable.matchAll(OBSIDIAN_LINK_PATTERN)) {
    const target = match[1]?.trim();
    if (target) {
      links.push(target);
    }
  }
  const markdownLinkStart = links.length;
  const visit = (node: MarkdownAstNode): void => {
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
  return { linkTargets: links, markdownLinkStart };
}
