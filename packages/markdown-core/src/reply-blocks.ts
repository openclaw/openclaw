import { buildCodeSpanIndex } from "./code-spans.js";
import { stripDowngradedToolCallText } from "./downgraded-tool-call-text.js";
import {
  isMarkdownFenceOpener,
  scanFenceSpans,
  startsCompleteFence,
  type FenceScanState,
} from "./fences.js";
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

type ReplyBlockState = {
  pendingTagFragment?: string;
  pendingFenceFragment?: string;
  fence?: FenceScanState;
  inlineCode?: { open: boolean };
  reasoningDepth?: number;
};

export function insideReplyBlock(state: ReplyBlockState, separator: string): boolean {
  if (state.pendingFenceFragment) {
    return !separator;
  }
  return Boolean(state.fence?.open || state.inlineCode?.open || state.reasoningDepth);
}

export function stripBlockResult(text: string): string {
  return /\[Tool Result for ID/i.test(text)
    ? stripDowngradedToolCallText(text, { preserveTrailingWhitespace: true })
    : text;
}

export function replyBlockSeparator(
  state: ReplyBlockState,
  next: string,
  remaining?: () => string,
): string {
  if (state.pendingTagFragment) {
    return "";
  }
  if (!state.pendingFenceFragment) {
    return "\n";
  }
  const open = state.fence?.open;
  if (!open || scanFenceSpans(state.pendingFenceFragment, state.fence).state.open) {
    return "";
  }
  const line = next.split("\n", 1)[0] ?? "";
  if (
    !line.startsWith(open.markerChar) ||
    scanFenceSpans(state.pendingFenceFragment + line, state.fence).state.open
  ) {
    return "\n";
  }
  return isMarkdownFenceOpener(line) && startsCompleteFence(remaining?.() ?? next) ? "\n" : "";
}

export function assembleReplyBlocks(
  blocks: readonly string[],
  remainingFromLast?: () => string,
): readonly string[] {
  if (blocks.length < 2) {
    return blocks;
  }
  let assembled: string[] | undefined;
  let owner = 0;
  let pendingTagFragment: string | undefined;
  let pendingFenceFragment: string | undefined;
  let code: ReturnType<typeof buildCodeSpanIndex> | undefined;
  for (const [index, raw] of blocks.entries()) {
    const state = {
      pendingTagFragment,
      pendingFenceFragment,
      fence: code?.fenceState,
      inlineCode: code?.inlineState,
    };
    const separator =
      index > 0
        ? replyBlockSeparator(state, raw, () =>
            remainingFromLast
              ? [...blocks.slice(index, -1), remainingFromLast()].join("\n")
              : blocks.slice(index).join("\n"),
          )
        : "";
    const block = insideReplyBlock(state, separator) ? raw : stripBlockResult(raw);
    if (block !== raw) {
      assembled ??= blocks.slice();
      assembled[index] = block;
    }
    if (index > 0 && !separator) {
      assembled ??= blocks.slice();
      assembled[owner] = (assembled[owner] ?? "") + block;
      assembled[index] = "";
    } else {
      owner = index;
    }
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
  return assembled ?? blocks;
}

export function joinReplyBlocks(
  blocks: readonly string[],
  remainingFromLast?: () => string,
): string {
  return assembleReplyBlocks(blocks, remainingFromLast).filter(Boolean).join("\n");
}
