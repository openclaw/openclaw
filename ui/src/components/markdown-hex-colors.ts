import type { MarkdownIt, Token } from "markdown-it";
import { hasMarkdownLinkBoundaries } from "./markdown-link-boundary.ts";
import type { MarkdownRenderEnv } from "./markdown-render-options.ts";
import { replaceMarkdownTextMatches, visitMarkdownProse } from "./markdown-text-replacements.ts";

// Shorter hex forms collide with ordinary issue numbers.
const HEX_COLOR_RE = /#[\da-f]{6}(?![.-]\w)/gi;
const COLOR_WORD_RADIUS = 80;
const COLOR_WORD_RE = /\b(?:colou?rs?|palettes?|hex(?:adecimal)?)\b/i;
const COLOR_FUNCTION_RE = /\b(?:rgba?|hsla?)\([^()\n]*\)/i;

export function installMarkdownHexColors(markdownParser: MarkdownIt): void {
  // Link owners run first; preserve reference metadata before text tokens are joined.
  markdownParser.core.ruler.before("text_join", "hex-colors", (state) => {
    // SAFETY: Chat supplies normalized render options; token-only callers pass an empty object.
    const env = state.env as Partial<MarkdownRenderEnv>;
    let context = env.colorContext ?? "";
    if (
      env.mode !== "message" ||
      ((!env.streamingPrefix || context === true) && !state.src.includes("#"))
    ) {
      return;
    }
    const numeric: { token: Token; offset: number }[] = [];
    visitMarkdownProse(state.tokens, (token, children, index) => {
      if (token.meta?.githubItemReference) {
        return index;
      }
      const text = token.content;
      const offset = context === true ? 0 : context.length;
      if (context !== true) {
        context = COLOR_FUNCTION_RE.test(text) || context + text + " ";
      }
      if (!text.includes("#")) {
        return index;
      }
      return replaceMarkdownTextMatches(state, children, index, HEX_COLOR_RE, (match) => {
        const value = match[0];
        if (!hasMarkdownLinkBoundaries(text, match.index, match.index + value.length)) {
          return null;
        }
        const color = new state.Token("hex_color", "", 0);
        color.content = value;
        if (/[a-f]/i.test(value)) {
          context = true;
        } else if (context !== true) {
          numeric.push({ token: color, offset: offset + match.index });
        }
        return [color];
      });
    });
    // A palette confirms every number; a word alone only describes nearby prose.
    if (context !== true) {
      for (const { token, offset } of numeric) {
        if (
          !COLOR_WORD_RE.test(
            context.slice(
              Math.max(0, offset - COLOR_WORD_RADIUS),
              offset + token.content.length + COLOR_WORD_RADIUS,
            ),
          )
        ) {
          token.type = "text";
          env.unresolvedColor = true;
        }
      }
      context = context.slice(-COLOR_WORD_RADIUS);
    }
    if (env.streamingPrefix) {
      env.colorContext = context;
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
