import type { MarkdownIt, Token } from "markdown-it";
import { ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE } from "../../../packages/markdown-core/src/assistant-transcript.js";
import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import type { SlashCommandDef } from "../lib/chat/commands.ts";
import type { ChatMessageRenderPreparation } from "../lib/chat/message-display.ts";
import { transcriptSkillReferences } from "../lib/chat/skill-references.ts";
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
type SessionLinkReference = {
  key: string;
  href: string;
  start: number;
  end: number;
  title?: string;
};
type SessionTextPart = string | { link: SessionLinkReference; text: string };
type SessionTextProjection = { text: string; start: number; end: number };
type VisibleTexts = {
  texts: readonly string[];
  readSessionProjections?: (
    readTitle: (key: string, href: string) => string | undefined,
  ) => readonly SessionTextProjection[];
};
const visibleTexts = new WeakMap<
  object,
  {
    markdown: string;
    document: boolean;
    assistant: boolean;
    userSkillCommands: VisibleTextOptions["userSkillCommands"];
    visible: VisibleTexts;
  }
>();

function collectVisibleText(
  tokens: readonly Token[],
  parts: string[],
  trees: [number, string][] | undefined,
  sessionLinks: SessionLinkReference[],
): void {
  let sessionLink: SessionLinkReference | undefined;
  for (const token of tokens) {
    switch (token.type) {
      case "inline":
        collectVisibleText(token.children ?? [], parts, trees, sessionLinks);
        break;
      case "link_open": {
        const key = String(token.attrGet("data-session-key") ?? "");
        const href = String(token.attrGet("data-session-href") ?? "");
        if (
          (key || href) &&
          !String(token.attrGet("class") ?? "")
            .split(/\s+/u)
            .includes("markdown-session-link--stored")
        ) {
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
      case "math_inline":
        parts.push(token.content);
        break;
      case "math_block":
        parts.push(token.content, "\n");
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
    cached.document === document &&
    cached.assistant === assistant &&
    cached.userSkillCommands === options.userSkillCommands
  ) {
    return cached.visible;
  }
  const sessionLinks: SessionLinkReference[] = [];
  let sessionTexts: SessionTextPart[][] | undefined;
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
      const humanMentions = prepared?.humanMentions;
      const selected = prepareMarkdownHumanMentions(
        markdown,
        humanMentions ?? [],
        parser.utils.normalizeReference,
        prepared?.agentMentions,
      );
      const source = normalizeMarkdownLineBreaks(
        stripUnsupportedCitationControlMarkers(selected.source),
      );
      const environment = normalizeMarkdownRenderOptions({
        fileLinks: true,
        sessionLinks: true,
        mode: options.mode,
        humanMentions,
        agentMentions: prepared?.agentMentions,
        assistantTranscriptRoleHeaders: assistant,
        skillReferences: transcriptSkillReferences(markdown, options.userSkillCommands),
      });
      environment.humanMentionTokens = selected.tokens;
      const trees: [number, string][] | undefined = assistant ? [] : undefined;
      collectVisibleText(parser.parse(source, environment), parts, trees, sessionLinks);
      raw = parts.join("");
      const projections = sessionLinks.length ? [trees?.length ? [...parts] : parts] : undefined;
      if (trees?.length) {
        for (const [index, text] of trees) {
          parts[index] = text;
        }
        tree = parts.join("");
        projections?.push(parts);
      }
      if (projections) {
        sessionTexts = projections.map((projection) => {
          const segments: SessionTextPart[] = [];
          let cursor = 0;
          for (const link of sessionLinks) {
            segments.push(projection.slice(cursor, link.start).join(""), {
              link,
              text: projection.slice(link.start, link.end).join(""),
            });
            cursor = link.end;
          }
          segments.push(projection.slice(cursor).join(""));
          return segments;
        });
      }
    } catch {
      // As in the renderer, failed parses keep literal source. Cache that result too.
    }
  }
  const texts = [raw.normalize("NFC")];
  if (tree !== undefined && tree !== raw) {
    texts.push(tree.normalize("NFC"));
  }
  const visible: VisibleTexts = { texts };
  if (sessionTexts) {
    const templates = sessionTexts;
    let resolved: readonly SessionTextProjection[] | undefined;
    visible.readSessionProjections = (readTitle) => {
      let changed = false;
      let hasTitle = false;
      for (const link of sessionLinks) {
        const title = readTitle(link.key, link.href);
        hasTitle ||= title !== undefined;
        if (link.title !== title) {
          link.title = title;
          changed = true;
        }
      }
      if (!resolved || changed) {
        resolved = hasTitle
          ? templates.map((parts, index) => {
              const source = (texts[index] ?? texts[0]!).replace(/\s+/gu, " ");
              const text = parts
                .map((part) => (typeof part === "string" ? part : (part.link.title ?? part.text)))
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
