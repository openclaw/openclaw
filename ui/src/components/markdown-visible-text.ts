import type { MarkdownIt, Token } from "markdown-it";
import { ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE } from "../../../packages/markdown-core/src/assistant-transcript.js";
import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import type { SlashCommandDef } from "../lib/chat/commands.ts";
import type { ChatMessageRenderPreparation } from "../lib/chat/message-display.ts";
import { transcriptSkillReferences } from "../lib/chat/skill-references.ts";
import { prepareMarkdownHumanMentions } from "./markdown-human-mentions.ts";
import { parseMarkdownJson, renderMarkdownJsonTree } from "./markdown-json.ts";
import { getLoadedMarkdownMath, loadMarkdownMath } from "./markdown-math-element.ts";
import { MAX_MATH_EXPRESSIONS } from "./markdown-math.ts";
import { createMarkdownParser } from "./markdown-parser.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import { normalizeMarkdownLineBreaks } from "./markdown-text.ts";

// Transcript search compares what a reader sees, not the syntax around it:
// `Title: \`fix\`` must match "title: fix". Parse with the transcript's own
// rules so raw HTML stays literal and disclosure summaries keep their inline text.
let parser: MarkdownIt | undefined;
// Letter-led prose lines have no Markdown structure to remove. Keep punctuation
// narrow: list markers, internal dots, colons, slashes, and markup need the parser.
const PLAIN_PROSE = /^(?:\p{L}[\p{L}\p{N} ,!?]*\.?(?:\n|$)|\n)*$/u;
type VisibleTextOptions = Pick<MarkdownRenderOptions, "mode"> & {
  prepared?: ChatMessageRenderPreparation;
  assistant?: boolean;
  userSkillCommands?: readonly SlashCommandDef[];
};
type SessionLinkReference = {
  key: string;
  href: string;
  start: number;
  end: number;
};
type SessionTextPart = string | { index: number; text: string };
type SessionTextProjection = { text: string; start: number; end: number };
type VisibleTexts = {
  texts: readonly string[];
  readMathTexts?: () => VisibleTexts | undefined;
  readSessionProjections?: (
    readTitle: (key: string, href: string) => string | undefined,
  ) => readonly SessionTextProjection[];
};
const visibleTexts = new WeakMap<
  object,
  {
    markdown: string;
    document?: boolean;
    assistant?: boolean;
    userSkillCommands: VisibleTextOptions["userSkillCommands"];
    visible: VisibleTexts;
  }
>();

function collectVisibleText(
  tokens: readonly Token[],
  parts: string[],
  trees: [number, string][] | undefined,
  sessionLinks: SessionLinkReference[],
  collectedMath?: [number, Token][],
): [number, Token][] | undefined {
  let math = collectedMath;
  let sessionLink: SessionLinkReference | undefined;
  for (const token of tokens) {
    switch (token.type) {
      case "inline":
        math = collectVisibleText(token.children ?? [], parts, trees, sessionLinks, math);
        break;
      case "link_open": {
        const key = String(token.attrGet("data-session-key") ?? "");
        const href = String(token.attrGet("data-session-href") ?? "");
        if (key || href) {
          sessionLink = { key, href, start: parts.length, end: parts.length };
          sessionLinks.push(sessionLink);
        }
        break;
      }
      case "link_close":
        if (sessionLink) {
          sessionLink.end = parts.length;
          sessionLink = undefined;
        }
        break;
      case "text":
      case "skill_reference":
      case "hex_color":
      case ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE:
      case "code_inline":
        parts.push(token.content);
        break;
      case "math_inline":
      case "math_block":
        if ((math?.length ?? 0) < MAX_MATH_EXPRESSIONS) {
          (math ??= []).push([parts.length, token]);
        }
        parts.push(token.content + (token.block ? "\n" : ""));
        break;
      case "code_block":
      case "fence": {
        if (trees) {
          const json = parseMarkdownJson(token.content, token.info.trim().split(/\s+/, 1)[0]);
          if (json?.root) {
            trees.push([parts.length, renderMarkdownJsonTree(json, "text") + "\n"]);
          }
        }
        parts.push(token.content);
        break;
      }
      case "human_mention":
        parts.push(token.content.startsWith("@") ? token.content.slice(1) : token.content);
        break;
      case "html_block":
      case "html_inline":
        // Raw HTML renders escaped; generated task-list checkboxes have no text.
        if (token.meta?.taskListPlugin !== true) {
          parts.push(/^<br\s*\/?>$/iu.test(token.content.trim()) ? "\n" : token.content);
        }
        break;
      case "softbreak":
      case "hardbreak":
        parts.push("\n");
        break;
      case "image":
        // Images render as media or a notice; a phrase must not match across them.
        parts.push("￼");
        break;
      default:
        if (token.block && token.nesting === -1) {
          parts.push("\n");
        }
    }
  }
  return math;
}

function withSessionTitles(
  texts: readonly string[],
  projections: readonly string[][] | undefined,
  sessionLinks: readonly SessionLinkReference[],
): VisibleTexts {
  const visible: VisibleTexts = { texts };
  if (projections) {
    const templates = projections.map((projection) => {
      const segments: SessionTextPart[] = [];
      let cursor = 0;
      for (const [index, link] of sessionLinks.entries()) {
        segments.push(projection.slice(cursor, link.start).join(""), {
          index,
          text: projection.slice(link.start, link.end).join(""),
        });
        cursor = link.end;
      }
      segments.push(projection.slice(cursor).join(""));
      return segments;
    });
    const titles: (string | undefined)[] = [];
    let resolved: readonly SessionTextProjection[] | undefined;
    visible.readSessionProjections = (readTitle) => {
      let changed = false;
      let hasTitle = false;
      for (const [index, link] of sessionLinks.entries()) {
        const title = readTitle(link.key, link.href);
        hasTitle ||= title !== undefined;
        if (titles[index] !== title) {
          titles[index] = title;
          changed = true;
        }
      }
      if (!resolved || changed) {
        resolved = hasTitle
          ? templates.map((parts, index) => {
              const source = (texts[index] ?? texts[0]!).replace(/\s+/gu, " ");
              const text = parts
                .map((part) =>
                  typeof part === "string" ? part : (titles[part.index] ?? part.text),
                )
                .join("")
                .normalize("NFC")
                .replace(/\s+/gu, " ");
              let start = 0;
              while (
                start < source.length &&
                start < text.length &&
                source[start] === text[start]
              ) {
                start += 1;
              }
              let end = text.length;
              let sourceEnd = source.length;
              while (end > start && sourceEnd > start && text[end - 1] === source[sourceEnd - 1]) {
                end -= 1;
                sourceEnd -= 1;
              }
              return { text, start, end };
            })
          : [];
      }
      return resolved;
    };
  }
  return visible;
}

/** Search the Raw and Tree presentations separately; a phrase cannot span two views. */
export function markdownVisibleTexts(
  owner: unknown,
  markdown: string,
  options: VisibleTextOptions = {},
): VisibleTexts {
  // Recovered views may wrap the same saved message in a new expansion. Its
  // immutable source owns the selected mention offsets for these exact bytes.
  const prepared = options.prepared?.displayMarkdown === markdown ? options.prepared : undefined;
  const sourceOwner = prepared?.message ?? owner;
  const cacheOwner =
    sourceOwner !== null && typeof sourceOwner === "object" ? sourceOwner : undefined;
  const document = options.mode === "document";
  const assistant = options.assistant === true;
  const cached = cacheOwner && visibleTexts.get(cacheOwner);
  if (
    cached &&
    cached.markdown === markdown &&
    (cached.document === undefined ||
      (cached.document === document &&
        cached.assistant === assistant &&
        cached.userSkillCommands === options.userSkillCommands))
  ) {
    return cached.visible;
  }
  const formatted = document || markdown.length <= MARKDOWN_PARSE_LIMIT;
  if (formatted && PLAIN_PROSE.test(markdown)) {
    const visible = { texts: [markdown.normalize("NFC")] };
    if (cacheOwner) {
      visibleTexts.set(cacheOwner, { markdown, visible, userSkillCommands: undefined });
    }
    return visible;
  }
  const sessionLinks: SessionLinkReference[] = [];
  let projections: string[][] | undefined;
  let raw = markdown;
  let tree: string | undefined;
  let readMathTexts: VisibleTexts["readMathTexts"];
  const json = formatted ? parseMarkdownJson(markdown) : null;
  if (json?.root && assistant) {
    tree = renderMarkdownJsonTree(json, "text");
  } else if (formatted && !json) {
    const parts: string[] = [];
    try {
      parser ??= createMarkdownParser();
      const humanMentions = prepared?.humanMentions;
      const selected = prepareMarkdownHumanMentions(
        markdown,
        humanMentions ?? [],
        parser.utils.normalizeReference,
      );
      const source = normalizeMarkdownLineBreaks(
        stripUnsupportedCitationControlMarkers(selected.source),
      );
      const environment = normalizeMarkdownRenderOptions({
        fileLinks: true,
        sessionLinks: true,
        mode: options.mode,
        humanMentions,
        assistantTranscriptRoleHeaders: assistant,
        skillReferences: transcriptSkillReferences(markdown, options.userSkillCommands),
      });
      environment.humanMentionTokens = selected.tokens;
      const trees: [number, string][] | undefined = assistant ? [] : undefined;
      const math = collectVisibleText(
        parser.parse(source, environment),
        parts,
        trees,
        sessionLinks,
      );
      raw = parts.join("");
      if (math) {
        const rawParts = trees?.length ? [...parts] : parts;
        let rendered: VisibleTexts | undefined;
        readMathTexts = () => {
          if (rendered) {
            return rendered;
          }
          const runtime = getLoadedMarkdownMath();
          if (!runtime) {
            if (typeof window !== "undefined") {
              void loadMarkdownMath();
            }
            return undefined;
          }
          const projected = [...rawParts];
          for (const [index, token] of math) {
            projected[index] =
              runtime.getMarkdownMathText(token.content, token.markup !== "\\)") +
              (token.block ? "\n" : "");
          }
          const texts = [projected.join("").normalize("NFC")];
          const mathProjections = sessionLinks.length
            ? [trees?.length ? [...projected] : projected]
            : undefined;
          if (trees?.length) {
            for (const [index, text] of trees) {
              projected[index] = text;
            }
            texts.push(projected.join("").normalize("NFC"));
            mathProjections?.push(projected);
          }
          rendered = withSessionTitles(texts, mathProjections, sessionLinks);
          return rendered;
        };
      }
      projections = sessionLinks.length ? [trees?.length ? [...parts] : parts] : undefined;
      if (trees?.length) {
        for (const [index, text] of trees) {
          parts[index] = text;
        }
        tree = parts.join("");
        projections?.push(parts);
      }
    } catch {
      // As in the renderer, failed parses keep literal source. Cache that result too.
    }
  }
  const texts = [raw.normalize("NFC")];
  if (tree !== undefined && tree !== raw) {
    texts.push(tree.normalize("NFC"));
  }
  const visible = withSessionTitles(texts, projections, sessionLinks);
  if (readMathTexts) {
    visible.readMathTexts = readMathTexts;
  }
  if (cacheOwner) {
    visibleTexts.set(cacheOwner, {
      markdown,
      document,
      assistant,
      userSkillCommands: options.userSkillCommands,
      visible,
    });
  }
  return visible;
}
