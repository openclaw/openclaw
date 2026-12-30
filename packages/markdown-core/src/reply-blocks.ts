import { buildCodeSpanIndex } from "./code-spans.js";
import { scanFenceSpans, type FenceScanState } from "./fences.js";
import { parseReasoningTagAt } from "./reasoning-tag-syntax.js";

function isPotentialTrailingFinalTagFragment(fragment: string): boolean {
  if (!fragment.startsWith("<") || fragment.includes(">")) {
    return false;
  }
  const body = fragment.toLowerCase().slice(1).trimStart().replace(/^\//, "").trimStart();
  if (!body) {
    return true;
  }
  const namePart = body.split(/[\s/>]/, 1)[0] ?? "";
  if (!namePart) {
    return true;
  }
  return "final".startsWith(namePart);
}

export function splitTrailingBlockTagFragment(
  text: string,
  isInsideCodeSpan: (index: number) => boolean,
): { text: string; pendingTagFragment?: string } {
  for (let cursor = 0; cursor < text.length;) {
    const start = text.indexOf("<", cursor);
    if (start === -1) {
      break;
    }
    cursor = start + 1;
    if (isInsideCodeSpan(start)) {
      continue;
    }
    const parsed = parseReasoningTagAt(text, start, false);
    if (parsed.kind === "pending") {
      return { text: text.slice(0, start), pendingTagFragment: text.slice(start) };
    }
    if (parsed.kind === "tag") {
      cursor = start + parsed.tag.text.length;
    }
  }
  const fragmentStart = text.lastIndexOf("<");
  if (fragmentStart === -1 || isInsideCodeSpan(fragmentStart)) {
    return { text };
  }
  const fragment = text.slice(fragmentStart);
  if (!isPotentialTrailingFinalTagFragment(fragment)) {
    return { text };
  }
  return {
    text: text.slice(0, fragmentStart),
    pendingTagFragment: fragment,
  };
}

export function splitTrailingFenceFragment(
  text: string,
  startsAtLineStart: boolean,
): { text: string; pendingFenceFragment?: string } {
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  if ((!startsAtLineStart && lineStart === 0) || !/^(?: {0,3})(?:`+|~+)$/.test(line)) {
    return { text };
  }
  return {
    text: text.slice(0, lineStart),
    pendingFenceFragment: line,
  };
}

export function replyBlockSeparator(state: {
  pendingTagFragment?: string;
  pendingFenceFragment?: string;
  fence?: FenceScanState;
}): string {
  if (state.pendingTagFragment) {
    return "";
  }
  if (!state.pendingFenceFragment) {
    return "\n";
  }
  return state.fence?.open && !scanFenceSpans(state.pendingFenceFragment, state.fence).state.open
    ? "\n"
    : "";
}

export function joinReplyBlocks(blocks: readonly string[]): string {
  if (blocks.length < 2) {
    return blocks[0] ?? "";
  }
  let result = "";
  let pendingTagFragment: string | undefined;
  let pendingFenceFragment: string | undefined;
  let code: ReturnType<typeof buildCodeSpanIndex> | undefined;
  for (const [index, block] of blocks.entries()) {
    const separator = result
      ? replyBlockSeparator({ pendingTagFragment, pendingFenceFragment, fence: code?.fenceState })
      : "";
    result += separator + block;
    if (index === blocks.length - 1) {
      break;
    }
    const input = (pendingFenceFragment ?? "") + (pendingTagFragment ?? "") + separator + block;
    const fence = splitTrailingFenceFragment(input, code?.fenceState.atLineStart ?? true);
    pendingFenceFragment = fence.pendingFenceFragment;
    const spans = buildCodeSpanIndex(fence.text, code?.inlineState, code?.fenceState);
    const tag = splitTrailingBlockTagFragment(fence.text, spans.isInside);
    pendingTagFragment = tag.pendingTagFragment;
    code = pendingTagFragment
      ? buildCodeSpanIndex(tag.text, code?.inlineState, code?.fenceState)
      : spans;
  }
  return result;
}
