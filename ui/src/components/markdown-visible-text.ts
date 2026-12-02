import type { MarkdownIt, Token } from "markdown-it";
import { ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE } from "../../../packages/markdown-core/src/assistant-transcript.js";
import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import type { SlashCommandDef } from "../lib/chat/commands.ts";
import type { ChatMessageRenderPreparation } from "../lib/chat/message-display.ts";
import { transcriptSkillReferences } from "../lib/chat/skill-references.ts";
import {
  prepareMarkdownMediaSource,
  projectMessageMedia,
} from "../pages/chat/components/chat-message-media-projection.ts";
import { prepareMarkdownHumanMentions } from "./markdown-human-mentions.ts";
import { parseMarkdownJson, renderMarkdownJsonTree } from "./markdown-json.ts";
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
const visibleTexts = new WeakMap<
  object,
  {
    markdown: string;
    document: boolean;
    assistant: boolean;
    userSkillCommands: VisibleTextOptions["userSkillCommands"];
    texts: readonly string[];
    expiresAt?: number;
  }
>();

function collectVisibleText(
  tokens: readonly Token[],
  parts: string[],
  trees: [number, string][] | undefined,
): void {
  for (const token of tokens) {
    switch (token.type) {
      case "inline":
        collectVisibleText(token.children ?? [], parts, trees);
        break;
      case "text":
      case "skill_reference":
      case "hex_color":
      case ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE:
      case "code_inline":
        parts.push(token.content);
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
}

/** Search the Raw and Tree presentations separately; a phrase cannot span two views. */
export function projectMarkdownSearchText(
  owner: unknown,
  displayMarkdown: string,
  options: VisibleTextOptions = {},
): { texts: readonly string[]; expiresAt?: number } {
  // Recovered views may wrap the same saved message in a new expansion. Its
  // immutable source owns the selected mention offsets for these exact bytes.
  const prepared =
    options.prepared?.displayMarkdown === displayMarkdown ? options.prepared : undefined;
  const sourceOwner = prepared?.message ?? owner;
  const cacheOwner =
    sourceOwner !== null && typeof sourceOwner === "object" ? sourceOwner : undefined;
  const document = options.mode === "document";
  const assistant = options.assistant === true;
  const cached = cacheOwner && visibleTexts.get(cacheOwner);
  if (
    cached &&
    (cached.expiresAt === undefined || Date.now() < cached.expiresAt) &&
    cached.markdown === displayMarkdown &&
    cached.document === document &&
    cached.assistant === assistant &&
    cached.userSkillCommands === options.userSkillCommands
  ) {
    return cached;
  }
  // Parse the same slot-bearing Markdown as the bubble so formatting can continue
  // across a positioned tile without making the words on its sides a phrase.
  const content = prepared?.normalizedMessage.content;
  const projection =
    assistant && prepared && content?.some((part) => part.type !== "text")
      ? projectMessageMedia(prepared.message, content)
      : undefined;
  const media =
    prepared && projection
      ? prepareMarkdownMediaSource(prepared, projection.orderedContent, {
          humanMentions: prepared.humanMentions,
        })
      : undefined;
  const markdown = media?.markdown ?? displayMarkdown;
  let raw = markdown;
  let tree: string | undefined;
  // Selected mention offsets belong to the same immutable message as this cache.
  // Recovered document-mode messages use the renderer's full parse path.
  const formatted =
    (document || markdown.length <= MARKDOWN_PARSE_LIMIT) && !PLAIN_PROSE.test(markdown);
  const json = formatted ? parseMarkdownJson(markdown) : null;
  if (json?.root && assistant) {
    tree = renderMarkdownJsonTree(json, "text");
  } else if (formatted && !json) {
    const parts: string[] = [];
    try {
      parser ??= createMarkdownParser();
      const humanMentions = media?.options.humanMentions ?? prepared?.humanMentions;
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
      collectVisibleText(parser.parse(source, environment), parts, trees);
      raw = parts.join("");
      if (trees?.length) {
        for (const [index, text] of trees) {
          parts[index] = text;
        }
        tree = parts.join("");
      }
    } catch {
      // As in the renderer, failed parses keep literal source. Cache that result too.
    }
  }
  if (media?.items.length) {
    const slots = new RegExp(media.prefix + "\\d+END", "g");
    raw = raw.replace(slots, "\uFFFC");
    tree = tree?.replace(slots, "\uFFFC");
  }
  const texts = [raw.normalize("NFC")];
  if (tree !== undefined && tree !== raw) {
    texts.push(tree.normalize("NFC"));
  }
  const result = {
    markdown: displayMarkdown,
    document,
    assistant,
    userSkillCommands: options.userSkillCommands,
    texts,
    expiresAt: projection?.nextPairingQrExpiresAt,
  };
  if (cacheOwner) {
    visibleTexts.set(cacheOwner, result);
  }
  return result;
}
