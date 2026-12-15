import type { MarkdownIt, Token } from "markdown-it";
import { ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE } from "../../../packages/markdown-core/src/assistant-transcript.js";
import { stripUnsupportedCitationControlMarkers } from "../../../src/shared/text/citation-control-markers.js";
import type { SlashCommandDef } from "../lib/chat/commands.ts";
import type { ChatMessageRenderPreparation } from "../lib/chat/message-display.ts";
import { transcriptSkillReferences } from "../lib/chat/skill-references.ts";
import { prepareMarkdownHumanMentions } from "./markdown-human-mentions.ts";
import { parseMarkdownJson, renderMarkdownJsonTree } from "./markdown-json.ts";
import {
  getLoadedMarkdownMath,
  joinsMathDigits,
  loadMarkdownMath,
} from "./markdown-math-element.ts";
import { MAX_MATH_EXPRESSIONS } from "./markdown-math.ts";
import { createMarkdownParser } from "./markdown-parser.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import { normalizeMarkdownLineBreaks } from "./markdown-text.ts";

let parser: MarkdownIt | undefined;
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
        if (token.meta?.taskListPlugin !== true) {
          parts.push(/^<br\s*\/?>$/iu.test(token.content.trim()) ? "\n" : token.content);
        }
        break;
      case "softbreak":
      case "hardbreak":
        parts.push("\n");
        break;
      case "image":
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

export function markdownVisibleTexts(
  owner: unknown,
  markdown: string,
  options: VisibleTextOptions = {},
): VisibleTexts {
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
  let visible: VisibleTexts | undefined;
  const json = formatted ? parseMarkdownJson(markdown) : null;
  if (json?.root && assistant) {
    const raw = markdown.normalize("NFC");
    const tree = renderMarkdownJsonTree(json, "text").normalize("NFC");
    visible = { texts: tree === raw ? [raw] : [raw, tree] };
  } else if (formatted && !json) {
    const sessionLinks: SessionLinkReference[] = [];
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
      if (math) {
        for (const [index, token] of math) {
          if (joinsMathDigits(parts[index], parts[index + 1])) {
            parts[index] = token.content + token.markup;
          }
        }
      }
      visible = projectParts(parts, trees, sessionLinks);
      if (math) {
        let rendered: VisibleTexts | undefined;
        visible.readMathTexts = () => {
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
          for (let i = math.length - 1; i >= 0; i--) {
            const [index, token] = math[i]!;
            let next = index + 1;
            while (parts[next] === "") {
              next++;
            }
            parts[index] =
              runtime.getMarkdownMathText(token.content, token.markup !== "\\)", parts[next]) +
              (token.block ? "\n" : "");
          }
          rendered = projectParts(parts, trees, sessionLinks);
          return rendered;
        };
      }
    } catch {}
  }
  visible ??= { texts: [markdown.normalize("NFC")] };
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

function projectParts(
  parts: string[],
  trees: [number, string][] | undefined,
  sessionLinks: readonly SessionLinkReference[],
): VisibleTexts {
  const texts = [parts.join("").normalize("NFC")];
  let tree: string[] | undefined;
  if (trees?.length) {
    tree = [...parts];
    for (const [index, text] of trees) {
      tree[index] = text;
    }
    texts.push(tree.join("").normalize("NFC"));
  }
  const visible: VisibleTexts = { texts };
  if (sessionLinks.length) {
    const projections = tree ? [parts, tree] : [parts];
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
          ? templates.map((segments, index) => {
              const source = (texts[index] ?? texts[0]!).replace(/\s+/gu, " ");
              const text = segments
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
