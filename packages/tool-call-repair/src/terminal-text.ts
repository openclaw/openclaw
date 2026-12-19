import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { detectToolCallShapedText, type ToolCallShapedTextDetection } from "./attempt.js";
import type { PlainTextToolCallProtectedRangeResolver } from "./contracts.js";
import { skipWhitespace } from "./grammar.js";
import { stripPlainTextToolCallBlocks } from "./payload.js";

export type ToolCallShapedTerminalText = {
  detection: ToolCallShapedTextDetection;
  /**
   * True only when the whole reply is malformed tool protocol: after removing standalone
   * tool-call blocks (protected code regions are never removed) nothing but whitespace remains,
   * or what remains is a complete sequence of transcript replay-notation calls
   * (`[tool call id=... name=...] {json}` / `[tool result id=... name=...] {json}`) covering the
   * entire residual text. Mixed prose and protocol text stays `false` so it keeps the shipped
   * log-only behavior. A call whose name is listed in `exemptToolNames` stays `false` too: the
   * caller decodes that envelope itself rather than treating it as leaked protocol.
   */
  suppressible: boolean;
};

const REPLAY_HEADER_RE =
  /\[tool (?:call|result) id=[^\s\]]{1,256} name=[A-Za-z_][A-Za-z0-9_.:-]{0,119}\][ \t]*(?=\{)/y;
const MAX_ASSESS_CHARS = 200_000;
const MAX_REPLAY_JSON_BODY_CHARS = 8_000;
const MAX_REPLAY_BLOCKS = 64;

/**
 * Classifies final assistant text for the delivery boundary on top of
 * {@link detectToolCallShapedText}. The detector is diagnostic and loose (it fires on fragments
 * inside prose and code); this adds the strict whole-text question the boundary needs before it
 * may suppress delivery: is the ENTIRE reply malformed tool protocol rather than prose (including
 * legitimate code discussions)?
 */
export function assessToolCallShapedTerminalText(
  text: string,
  options: {
    resolveProtectedRanges?: PlainTextToolCallProtectedRangeResolver;
    /** Lowercased tool names whose envelope the caller decodes; never suppressible. */
    exemptToolNames?: ReadonlySet<string>;
  } = {},
): ToolCallShapedTerminalText | undefined {
  const detection = detectToolCallShapedText(text);
  if (!detection) {
    return undefined;
  }
  if (detection.toolName && options.exemptToolNames?.has(detection.toolName.toLowerCase())) {
    return { detection, suppressible: false };
  }
  if (text.length > MAX_ASSESS_CHARS) {
    return { detection, suppressible: false };
  }
  const stripped = stripPlainTextToolCallBlocks(text, options).trim();
  if (stripped.length === 0) {
    return { detection, suppressible: true };
  }
  const replayEnd = findReplayNotationSpanEnd(stripped, skipWhitespace(stripped, 0));
  return { detection, suppressible: replayEnd === stripped.length };
}

function findReplayNotationSpanEnd(text: string, start: number): number | undefined {
  let cursor = start;
  let blocks = 0;
  while (cursor < text.length) {
    cursor = skipWhitespace(text, cursor);
    if (cursor >= text.length) {
      break;
    }
    REPLAY_HEADER_RE.lastIndex = cursor;
    const header = REPLAY_HEADER_RE.exec(text);
    if (!header) {
      return undefined;
    }
    cursor += header[0].length;
    if (text[cursor] !== "{") {
      return undefined;
    }
    const fragment = extractBalancedJsonPrefix(
      text.slice(cursor, cursor + MAX_REPLAY_JSON_BODY_CHARS + 1),
    );
    if (!fragment) {
      return undefined;
    }
    const body = text.slice(cursor, cursor + fragment.endIndex + 1);
    if (asOptionalRecord(safeParseJson(body)) === undefined) {
      return undefined;
    }
    cursor += fragment.endIndex + 1;
    blocks += 1;
    if (blocks >= MAX_REPLAY_BLOCKS) {
      return cursor >= text.length ? cursor : undefined;
    }
  }
  return blocks > 0 ? cursor : undefined;
}
