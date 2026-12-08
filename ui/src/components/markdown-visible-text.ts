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
type VisibleTextCacheEntry = {
  markdown: string;
  document?: boolean;
  assistant?: boolean;
  userSkillCommands?: VisibleTextOptions["userSkillCommands"];
  texts: string[];
  mathPending?: true;
};
const visibleTexts = new WeakMap<object, VisibleTextCacheEntry>();

function collectVisibleText(
  tokens: readonly Token[],
  parts: string[],
  trees: [number, string][] | undefined,
  collectedMath?: [number, Token][],
): [number, Token][] | undefined {
  let math = collectedMath;
  for (const token of tokens) {
    switch (token.type) {
      case "inline":
        math = collectVisibleText(token.children ?? [], parts, trees, math);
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

/** Search the Raw and Tree presentations separately; a phrase cannot span two views. */
export function markdownVisibleTexts(
  owner: unknown,
  markdown: string,
  options: VisibleTextOptions = {},
): readonly string[] {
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
        !(cached.mathPending && getLoadedMarkdownMath()) &&
        cached.userSkillCommands === options.userSkillCommands))
  ) {
    return cached.texts;
  }
  const formatted = document || markdown.length <= MARKDOWN_PARSE_LIMIT;
  if (formatted && PLAIN_PROSE.test(markdown)) {
    const texts = [markdown.normalize("NFC")];
    if (cacheOwner) {
      visibleTexts.set(cacheOwner, { markdown, texts });
    }
    return texts;
  }
  let raw = markdown;
  let tree: string | undefined;
  let rendered: string[] | undefined;
  let mathPending = false;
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
      const math = collectVisibleText(parser.parse(source, environment), parts, trees);
      raw = parts.join("");
      const mathRuntime = math && getLoadedMarkdownMath();
      const mathParts = mathRuntime ? [...parts] : undefined;
      if (math && mathParts && mathRuntime) {
        for (const [index, token] of math) {
          mathParts[index] =
            mathRuntime.getMarkdownMathText(token.content, token.markup !== "\\)") +
            (token.block ? "\n" : "");
        }
        rendered = [mathParts.join("")];
      } else if (math && typeof window !== "undefined") {
        mathPending = true;
        void loadMarkdownMath();
      }
      if (trees?.length) {
        for (const [index, text] of trees) {
          parts[index] = text;
          if (mathParts) {
            mathParts[index] = text;
          }
        }
        tree = parts.join("");
        if (mathParts) {
          rendered?.push(mathParts.join(""));
        }
      }
    } catch {
      // As in the renderer, failed parses keep literal source. Cache that result too.
    }
  }
  const texts = [raw.normalize("NFC")];
  if (tree !== undefined && tree !== raw) {
    texts.push(tree.normalize("NFC"));
  }
  if (rendered) {
    for (const text of rendered) {
      const normalized = text.normalize("NFC");
      if (!texts.includes(normalized)) {
        texts.push(normalized);
      }
    }
  }
  if (cacheOwner) {
    const entry: VisibleTextCacheEntry = {
      markdown,
      document,
      assistant,
      userSkillCommands: options.userSkillCommands,
      texts,
    };
    if (mathPending) {
      entry.mathPending = true;
    }
    visibleTexts.set(cacheOwner, entry);
  }
  return texts;
}
