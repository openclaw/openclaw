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
 * Element names a DSML delimiter can introduce. A marker in prose is a delimiter
 * only when one of these follows it: an answer about the format itself quotes
 * `<|DSML|` with ordinary words after it, and treating those words as a tag body
 * deletes the sentence.
 */
const DSML_TAG_NAMES = [
  "function_calls",
  "tool_use_error",
  "tool_calls",
  "tool_call",
  "parameter",
  "invoke",
  "calls",
];
const DSML_TAG_NAME_RE = new RegExp(`^(?:${DSML_TAG_NAMES.join("|")})\\b`);

/**
 * A DSML delimiter that escaped its block: the recoverer can consume the opening
 * `<marker>tool_calls>` while a closing `</marker>parameter>` (or any other tag from
 * the consumed body) stays in visible text. Delimiters are never prose, so any
 * self-contained tag carrying the DSML marker and an element name is removed
 * wherever it appears. The body is bounded because a truncated tag must not
 * swallow the rest of a message.
 */
const STRAY_DSML_TAG_RE = new RegExp(
  `</?${DEEPSEEK_DSML_MARKER_PATTERN}(?:${DSML_TAG_NAMES.join("|")})\\b[^<>]{0,200}>`,
  "g",
);

/** True when the text after a marker is, or could still become, a DSML element name. */
function isDsmlTagName(name: string): boolean {
  return DSML_TAG_NAME_RE.test(name) || DSML_TAG_NAMES.some((tag) => tag.startsWith(name));
}

/**
 * Length of a trailing tag that has no `>` yet and could still become a DSML
 * delimiter.
 *
 * A tail is only held while it can still resolve to one of the shared DSML
 * markers: `rest` must either already carry a full marker (so a stream that ends
 * here dropped a real delimiter) or be a prefix of one (so the next chunk may
 * complete it). Ordinary prose that merely starts with `<|`, `</|` or `<｜` — the
 * F# and Haskell pipeline operators, a shell `</|` fragment — is disproved on
 * arrival and released instead of being withheld until flush.
 *
 * Narrowing contributed by vinny4820 (PR review, 2026-12-05) after live A/B
 * runs showed the previous `<|`-only classifier dropping ordinary reply text.
 * Extended 2026-12-10: a full marker is only a delimiter when a DSML element
 * name follows it, so prose that quotes the marker survives instead of being
 * consumed as a tag body (also vinny4820, same rig, text-loss row on this head).
 */
function partialDsmlTagLength(text: string, final: boolean): number {
  const open = text.lastIndexOf("<");
  if (open === -1) {
    return 0;
  }
  const tail = text.slice(open);
  if (tail.length > 256 || tail.includes(">")) {
    return 0;
  }
  const rest = tail.slice(tail.startsWith("</") ? 2 : 1);
  const matches = DEEPSEEK_DSML_MARKERS.some((marker) =>
    rest.startsWith(marker)
      ? isDsmlTagName(rest.slice(marker.length))
      : !final && marker.startsWith(rest),
  );
  return matches ? tail.length : 0;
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
        const cut = partialDsmlTagLength(buffer, true);
        emit(cut ? buffer.slice(0, buffer.length - cut) : buffer);
        buffer = "";
        return output;
      }

      const keep = longestDsmlTokenPrefixSuffixLength(buffer, DSML_OPEN_TOKENS, MAX_OPEN_TOKEN_LEN);
      const settled = buffer.slice(0, buffer.length - keep);
      // Hold a trailing partial delimiter too: the next chunk may complete it.
      const emitLength = settled.length - partialDsmlTagLength(settled, false);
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
