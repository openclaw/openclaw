import { expectDefined } from "@openclaw/normalization-core";
import { fromMarkdown } from "mdast-util-from-markdown";

type PositionedMarkdownNode = {
  type: string;
  url?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: PositionedMarkdownNode[];
};

const EXPLICIT_FILE_LINK_PREFILTER_RE = /(?:file:|sandbox:\/)/i;
const EXPLICIT_SANDBOX_FILE_LINK_RE = /^sandbox:(\/(?!\/).+)/i;

function normalizeExplicitFileLinkDestination(url: string): string | undefined {
  if (/^file:/i.test(url)) {
    return url;
  }
  const sandboxMatch = EXPLICIT_SANDBOX_FILE_LINK_RE.exec(url);
  if (sandboxMatch) {
    return `file://${sandboxMatch[1]}`;
  }
  return undefined;
}

/** Returns parser-owned source spans for links, images, and reference definitions. */
export function findMarkdownLinkSourceSpans(markdown: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const pending = [tree];

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) {
      continue;
    }
    if (["link", "image", "linkReference", "imageReference", "definition"].includes(node.type)) {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        spans.push([start, end]);
      }
      // The outer link owns nested image source, so overlapping spans are not useful to callers.
      continue;
    }
    for (const child of node.children ?? []) {
      pending.push(child);
    }
  }

  return spans.toSorted((left, right) => left[0] - right[0]);
}

/** Explicit file links are attachment requests; references and images retain their own contracts. */
export function findMarkdownFileLinkSpans(markdown: string): Array<{
  start: number;
  end: number;
  destination: string;
}> {
  if (!EXPLICIT_FILE_LINK_PREFILTER_RE.test(markdown)) {
    return [];
  }
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const links: Array<{ start: number; end: number; destination: string }> = [];
  const pending = [tree];
  while (pending.length > 0) {
    const span = pending.pop();
    if (!span) {
      continue;
    }
    let node = span;
    // Emphasis with no other content belongs to the attachment, not the surrounding prose.
    while ((node.type === "strong" || node.type === "emphasis") && node.children?.length === 1) {
      node = expectDefined(node.children[0], "Sole emphasis child");
    }
    const destination =
      node.type === "link" && node.url ? normalizeExplicitFileLinkDestination(node.url) : undefined;
    if (destination) {
      const start = span.position?.start?.offset;
      const end = span.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        links.push({ start, end, destination });
      }
    } else {
      pending.push(...(node.children ?? []));
    }
  }
  return links.toSorted((left, right) => left.start - right.start);
}
