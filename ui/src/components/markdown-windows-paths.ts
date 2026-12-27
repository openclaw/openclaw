import type { MarkdownIt } from "markdown-it";

const WINDOWS_PATH_START_RE = /^[("'[<]?(?:[A-Za-z]:[\\/]|\\\\[^\s\\/])/;
const ASCII_PUNCTUATION_RE = /^[!-/:-@[-`{-~]$/;

export function installMarkdownWindowsPaths(markdownParser: MarkdownIt): void {
  markdownParser.inline.ruler.before("escape", "windows_path_backslash", (state, silent) => {
    const { src, pos } = state;
    if (src.charCodeAt(pos) !== 0x5c) {
      return false;
    }
    let start = pos;
    while (start > 0 && !/\s/.test(src[start - 1] ?? "")) {
      start--;
    }
    if (!WINDOWS_PATH_START_RE.test(src.slice(start, pos + 3))) {
      return false;
    }
    const length = ASCII_PUNCTUATION_RE.test(src[pos + 1] ?? "") ? 2 : 1;
    if (!silent) {
      state.pending += src.slice(pos, pos + length);
    }
    state.pos += length;
    return true;
  });
}
