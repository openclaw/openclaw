import { getRenderedMarkdownMathSource } from "../../../components/markdown-math-element.ts";
import type { ChatSelectionSource } from "../../../lib/chat/chat-types.ts";

/** Read prose and original equation literals in alternating parts. */
export function selectedMathParts(root: Element, range: Range, readText: (part: Range) => string) {
  const parts: string[] = [];
  const part = range.cloneRange();
  for (const leaf of root.getElementsByTagName("openclaw-markdown-math")) {
    const math = getRenderedMarkdownMathSource(leaf);
    if (math && range.intersectsNode(leaf)) {
      part.setEndBefore(leaf);
      parts.push(readText(part), math.literal);
      part.setStartAfter(leaf);
    }
  }
  if (parts.length) {
    part.setEnd(range.endContainer, range.endOffset);
    parts.push(readText(part));
    return parts;
  }
  return undefined;
}

/** Resolve the saved DOM text offsets without changing the transcript's text nodes. */
export function resolveChatCommentAnchor(
  bubbles: Iterable<HTMLElement>,
  source: ChatSelectionSource,
) {
  const bubble = Array.from(bubbles).find(
    (element) =>
      element.isConnected &&
      (source.entryId
        ? element.dataset.entryId === source.entryId
        : Boolean(source.messageId) && element.dataset.messageId === source.messageId),
  );
  if (!bubble) {
    return null;
  }
  const walker = bubble.ownerDocument.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) {
      nodes.push(walker.currentNode);
    }
  }
  const range = bubble.ownerDocument.createRange();
  let offset = 0;
  let started = false;
  let ended = false;
  for (const node of nodes) {
    const next = offset + node.length;
    if (!started && source.start >= offset && source.start <= next) {
      range.setStart(node, source.start - offset);
      started = true;
    }
    if (started && source.end >= offset && source.end <= next) {
      range.setEnd(node, source.end - offset);
      ended = true;
      break;
    }
    offset = next;
  }
  // Rendered selections include line breaks that DOM Range text can omit. Never
  // pin a stale offset to different content after a message is replaced.
  if (!ended) {
    return null;
  }
  const projected =
    source.quoteText !== undefined
      ? selectedMathParts(bubble, range, (part) => part.toString())?.join("")
      : undefined;
  if ((projected ?? range.toString()).replace(/\s/gu, "") !== source.text.replace(/\s/gu, "")) {
    return null;
  }
  return { bubble, range, nodes };
}

export function chatCommentLineEnd(
  anchor: NonNullable<ReturnType<typeof resolveChatCommentAnchor>>,
) {
  const rect = Array.from(anchor.range.getClientRects()).findLast(
    (item) => item.width && item.height,
  );
  if (!rect) {
    return null;
  }
  let right = rect.right;
  const line = anchor.bubble.ownerDocument.createRange();
  for (const node of anchor.nodes) {
    if (!node.textContent?.trim()) {
      continue;
    }
    line.selectNodeContents(node);
    for (const part of line.getClientRects()) {
      if (Math.abs(part.top - rect.top) < Math.min(part.height, rect.height) / 2) {
        right = Math.max(right, part.right);
      }
    }
  }
  return { right, top: rect.top, height: rect.height };
}
