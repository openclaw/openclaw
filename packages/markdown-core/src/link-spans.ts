import { fromMarkdown } from "mdast-util-from-markdown";

type PositionedMarkdownNode = {
  type: string;
  url?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: PositionedMarkdownNode[];
};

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
  if (!/file:/i.test(markdown)) {
    return [];
  }
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const links: Array<{ start: number; end: number; destination: string }> = [];
  const pending = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) {
      continue;
    }
    if (node.type === "link" && node.url && /^file:/i.test(node.url)) {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        links.push({ start, end, destination: node.url });
      }
    } else {
      pending.push(...(node.children ?? []));
    }
  }
  return links.toSorted((left, right) => left.start - right.start);
}
