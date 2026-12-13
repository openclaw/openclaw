import { expectDefined } from "@openclaw/normalization-core";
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

const SANDBOX_PATH_LINK = /^sandbox:\/(?!\/)/i;

function attachmentDestination(url: string): string | undefined {
  if (/^file:/i.test(url)) {
    return url;
  }
  return SANDBOX_PATH_LINK.test(url) ? `file://${url.slice(8)}` : undefined;
}

/** Explicit file links are attachment requests; references and images retain their own contracts. */
export function findMarkdownFileLinkSpans(markdown: string): Array<{
  start: number;
  end: number;
  destination: string;
  sandbox: boolean;
}> {
  if (!/file:|sandbox:\//i.test(markdown)) {
    return [];
  }
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const links: Array<{ start: number; end: number; destination: string; sandbox: boolean }> = [];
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
      node.type === "link" && node.url ? attachmentDestination(node.url) : undefined;
    if (destination) {
      const start = span.position?.start?.offset;
      const end = span.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        links.push({ start, end, destination, sandbox: SANDBOX_PATH_LINK.test(node.url ?? "") });
      }
    } else {
      pending.push(...(node.children ?? []));
    }
  }
  return links.toSorted((left, right) => left.start - right.start);
}

/** Replaces local file links with their visible label for surfaces that cannot open host files. */
export function replaceMarkdownFileLinksWithLabels(markdown: string): string {
  if (!/file:/i.test(markdown)) {
    return markdown;
  }
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const replacements: Array<{ start: number; end: number; label: string }> = [];
  const pending = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) {
      continue;
    }
    if (node.type === "link" && node.url && /^file:/i.test(node.url)) {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      const labelStart = node.children?.[0]?.position?.start?.offset;
      const labelEnd = node.children?.at(-1)?.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        replacements.push({
          start,
          end,
          label:
            labelStart === undefined || labelEnd === undefined
              ? ""
              : markdown.slice(labelStart, labelEnd),
        });
      }
      continue;
    }
    pending.push(...(node.children ?? []));
  }
  let text = markdown;
  for (const { start, end, label } of replacements.toSorted((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + label + text.slice(end);
  }
  return text;
}
