import { expectDefined } from "@openclaw/normalization-core";
import { fromMarkdown } from "mdast-util-from-markdown";
import { findMarkdownLinkDestinations } from "./markdown-link-regions.js";

type PositionedMarkdownNode = {
  type: string;
  url?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: PositionedMarkdownNode[];
};

export function findMarkdownLinkSourceSpans(markdown: string): Array<[number, number]> {
  const mayHaveAutolink =
    markdown.includes("<") && markdown.includes(">") && /[:@]/u.test(markdown);
  if (!mayHaveAutolink && (!markdown.includes("[") || !/\][(:]/u.test(markdown))) {
    return [];
  }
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
      continue;
    }
    for (const child of node.children ?? []) {
      pending.push(child);
    }
  }

  return spans.toSorted((left, right) => left[0] - right[0]);
}

export function findMarkdownLinkRegions(markdown: string) {
  return {
    spans: findMarkdownLinkSourceSpans(markdown),
    destinations: findMarkdownLinkDestinations(markdown),
  };
}

const SANDBOX_PATH_LINK = /^sandbox:\/(?!\/)/i;

function attachmentDestination(url: string): string | undefined {
  if (/^file:/i.test(url)) {
    return url;
  }
  return SANDBOX_PATH_LINK.test(url) ? `file://${url.slice(8)}` : undefined;
}

export function findMarkdownFileLinkSpans(markdown: string): Array<{
  start: number;
  end: number;
  destination: string;
}> {
  if (!/file:|sandbox:\//i.test(markdown)) {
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
    while ((node.type === "strong" || node.type === "emphasis") && node.children?.length === 1) {
      node = expectDefined(node.children[0], "Sole emphasis child");
    }
    const destination =
      node.type === "link" && node.url ? attachmentDestination(node.url) : undefined;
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
