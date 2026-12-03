import {
  DEEPSEEK_DSML_MARKERS,
  DEEPSEEK_DSML_MARKER_PATTERN,
  DEEPSEEK_DSML_TOOL_OPEN_TOKENS,
  findEarliestDsmlToken,
  longestDsmlTokenPrefixSuffixLength,
} from "./deepseek-dsml-grammar.js";

/**
 * DeepSeek DSML streaming text filter.
 * Removes provider-emitted DSML tool markup while buffering split tag prefixes
 * across streamed chunks.
 */
const DSML_OPEN_TOKENS = [
  ...DEEPSEEK_DSML_TOOL_OPEN_TOKENS,
  ...DEEPSEEK_DSML_MARKERS.map((marker) => `<${marker}tool_use_error>`),
];
const MAX_OPEN_TOKEN_LEN = Math.max(...DSML_OPEN_TOKENS.map((token) => token.length));

/**
 * A DSML delimiter that escaped its block: the recoverer can consume the opening
 * `<marker>tool_calls>` while a closing `</marker>parameter>` (or any other tag from
 * the consumed body) stays in visible text. Delimiters are never prose, so any
 * self-contained tag carrying the DSML marker is removed wherever it appears.
 * The body is bounded because a truncated tag must not swallow the rest of a message.
 */
const STRAY_DSML_TAG_RE = new RegExp(`</?${DEEPSEEK_DSML_MARKER_PATTERN}[^<>]{0,200}>`, "g");

/** Length of a trailing tag that has no `>` yet and could still become a DSML delimiter. */
function partialDsmlTagLength(text: string): number {
  const open = text.lastIndexOf("<");
  if (open === -1) {
    return 0;
  }
  const tail = text.slice(open);
  if (tail.length > 256 || tail.includes(">")) {
    return 0;
  }
  return /^<\/?[|｜]/.test(tail) ? tail.length : 0;
}

/** Create an incremental text filter that strips DeepSeek DSML tool blocks. */
export function createDeepSeekTextFilter() {
  let buffer = "";
  // Only the matching delimiter and kind may end the block being suppressed.
  let closeToken: string | undefined;

  const consume = (final: boolean): string[] => {
    const output: string[] = [];
    const emit = (text: string) => {
      const visible = text.replace(STRAY_DSML_TAG_RE, "");
      if (visible) {
        output.push(visible);
      }
    };

    while (buffer) {
      if (closeToken) {
        const closeIndex = buffer.indexOf(closeToken);
        if (closeIndex !== -1) {
          buffer = buffer.slice(closeIndex + closeToken.length);
          closeToken = undefined;
          continue;
        }
        // Keep a suffix that could still become a closing tag once the next
        // streamed chunk arrives; on final flush, drop the unterminated block.
        const keep = final ? 0 : Math.min(buffer.length, closeToken.length - 1);
        buffer = buffer.slice(buffer.length - keep);
        if (final) {
          closeToken = undefined;
        }
        return output;
      }

      const open = findEarliestDsmlToken(buffer, DSML_OPEN_TOKENS);
      if (open) {
        emit(buffer.slice(0, open.index));
        buffer = buffer.slice(open.index + open.token.length);
        closeToken = open.token.replace("<", "</");
        continue;
      }

      if (final) {
        // A tag cut off at the end of the stream is a truncated delimiter, not prose.
        const cut = partialDsmlTagLength(buffer);
        emit(cut ? buffer.slice(0, buffer.length - cut) : buffer);
        buffer = "";
        return output;
      }

      const keep = longestDsmlTokenPrefixSuffixLength(buffer, DSML_OPEN_TOKENS, MAX_OPEN_TOKEN_LEN);
      const settled = buffer.slice(0, buffer.length - keep);
      // Hold a trailing partial delimiter too: the next chunk may complete it.
      const emitLength = settled.length - partialDsmlTagLength(settled);
      if (emitLength <= 0) {
        return output;
      }
      emit(buffer.slice(0, emitLength));
      buffer = buffer.slice(emitLength);
      return output;
    }
    return output;
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      return consume(false);
    },
    flush() {
      return consume(true);
    },
  };
}
