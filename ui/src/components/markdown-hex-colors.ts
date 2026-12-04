import type { MarkdownIt, Token } from "markdown-it";
import { hasMarkdownLinkBoundaries } from "./markdown-link-boundary.ts";
import type { MarkdownRenderEnv } from "./markdown-render-options.ts";
import {
  markdownInlineChildren,
  replaceMarkdownTextMatches,
} from "./markdown-text-replacements.ts";

export type MarkdownColorContext = { hasColor: boolean; proseTail: string };

// Shorter hex forms collide with ordinary issue numbers.
const HEX_COLOR_RE = /#[\da-f]{6}(?![\da-f])/gi;
const COLOR_WORD_RADIUS = 80;
const COLOR_WORD_RE = /\b(?:colou?rs?|palettes?|hex(?:adecimal)?)\b/i;
const COLOR_FUNCTION_RE = /\b(?:rgba?|hsla?)\([^()\n]*\)/i;

export function installMarkdownHexColors(markdownParser: MarkdownIt): void {
  // Link owners run first; preserve reference metadata before text tokens are joined.
  markdownParser.core.ruler.before("text_join", "hex-colors", (state) => {
    // SAFETY: Chat supplies normalized render options; token-only callers pass an empty object.
    const env = state.env as Partial<MarkdownRenderEnv>;
    if (
      env.mode !== "message" ||
      ((!env.streamingPrefix || env.colorContext?.hasColor) && !state.src.includes("#"))
    ) {
      return;
    }
    const numeric: { token: Token; offset: number }[] = [];
    let prose = env.colorContext?.proseTail ?? "";
    let hasColor = env.colorContext?.hasColor ?? false;
    for (const children of markdownInlineChildren(state.tokens)) {
      let linkDepth = 0;
      for (let index = 0; index < children.length; index += 1) {
        const token = children[index]!;
        if (token.type === "link_open" || token.type === "link_close") {
          linkDepth += token.nesting;
        }
        if (token.type !== "text" || token.meta?.githubItemReference || linkDepth !== 0) {
          continue;
        }
        const offset = prose.length;
        if (!hasColor) {
          prose += token.content + " ";
        }
        hasColor ||= COLOR_FUNCTION_RE.test(token.content);
        if (!token.content.includes("#")) {
          continue;
        }
        index = replaceMarkdownTextMatches(state, children, index, HEX_COLOR_RE, (match) => {
          const end = match.index + match[0].length;
          if (
            !hasMarkdownLinkBoundaries(token.content, match.index, end) ||
            /^[.-]\w/u.test(token.content.slice(end))
          ) {
            return null;
          }
          const color = new state.Token("hex_color", "", 0);
          color.content = match[0];
          if (/[a-f]/i.test(color.content)) {
            hasColor = true;
          } else if (!hasColor) {
            numeric.push({ token: color, offset: offset + match.index });
          }
          return [color];
        });
      }
    }
    // A palette may confirm an earlier number. A word alone only describes nearby prose.
    for (const { token, offset } of numeric) {
      if (
        !hasColor &&
        !COLOR_WORD_RE.test(
          prose.slice(
            Math.max(0, offset - COLOR_WORD_RADIUS),
            offset + token.content.length + COLOR_WORD_RADIUS,
          ),
        )
      ) {
        token.type = "text";
        if (env.streamingPrefix) {
          env.unresolvedColor = true;
        }
      }
    }
    if (env.streamingPrefix) {
      env.colorContext = { hasColor, proseTail: hasColor ? "" : prose.slice(-COLOR_WORD_RADIUS) };
    }
  });
  markdownParser.renderer.rules.hex_color = (tokens, index) => {
    const color = tokens[index]!.content;
    // Only the validated hex token enters this image; no style or HTML allowlist expansion.
    const image = encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path fill="${color}" d="M0 0h16v16H0z"/></svg>`,
    );
    return `<span class="markdown-hex-color"><img class="markdown-hex-color__swatch" src="data:image/svg+xml,${image}" alt="" aria-hidden="true">${color}</span>`;
  };
}
