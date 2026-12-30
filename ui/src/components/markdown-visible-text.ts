import type { MarkdownIt, Token } from "markdown-it";
import { ASSISTANT_TRANSCRIPT_ROLE_NODE_TYPE } from "../../../packages/markdown-core/src/assistant-transcript.js";
import type { SlashCommandDef } from "../lib/chat/commands.ts";
import type { ChatMessageRenderPreparation } from "../lib/chat/message-display.ts";
import { transcriptSkillReferences } from "../lib/chat/skill-references.ts";
import { truncateText } from "../lib/format.ts";
import { markdownHighlightingPending } from "./markdown-code-blocks.ts";
import { prepareMarkdownHumanMentions } from "./markdown-human-mentions.ts";
import { parseMarkdownJson, renderMarkdownJsonTree } from "./markdown-json.ts";
import { createMarkdownParser } from "./markdown-parser.ts";
import {
  MARKDOWN_PARSE_LIMIT,
  normalizeMarkdownRenderOptions,
  type MarkdownRenderOptions,
} from "./markdown-render-options.ts";
import type { StreamingMarkdownState } from "./markdown-streaming-state.ts";
import {
  canAppendStreamingMarkdown,
  hasFileLabelCollision,
  splitStableStreamingMarkdown,
  streamingTailParseLimit,
} from "./markdown-streaming.ts";
import {
  appendMarkdownTruncationNotice,
  MARKDOWN_CHAR_LIMIT,
  normalizeMarkdownInput,
} from "./markdown.ts";

let parser: MarkdownIt | undefined;
const FENCE_LINE_RE = /^ {0,3}(?:```|~~~)/mu;
const PLAIN_PROSE = /^(?:\p{L}[\p{L}\p{N} ,!?]*\.?(?:\n|$)|\n)*$/u;
type VisibleTextOptions = Pick<MarkdownRenderOptions, "mode" | "parseLimit"> & {
  prepared?: ChatMessageRenderPreparation;
  assistant?: boolean;
  streaming?: boolean;
  userSkillCommands?: readonly SlashCommandDef[];
};
type MarkdownVisiblePart = { markdown: string; parseLimit: number; stable?: boolean };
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
type Projection = {
  parts: string[];
  trees: [number, string][] | undefined;
  sessionLinks: SessionLinkReference[];
  mathLabels: string[];
  filePaths: Set<string>;
};
// Live messages are new objects on every delta, so reuse is keyed by their append-only text.
type StreamProjection = {
  key: string;
  split: StreamingMarkdownState;
  stable?: Projection & { markdown: string };
};
const STREAM_PROJECTION_LIMIT = 8;
const streamProjections: StreamProjection[] = [];

function streamProjection(key: string, markdown: string): StreamProjection {
  const index = streamProjections.findIndex(
    (entry) => entry.key === key && markdown.startsWith(entry.split.split?.markdown ?? ""),
  );
  const entry = index < 0 ? { key, split: {} } : streamProjections.splice(index, 1)[0]!;
  streamProjections.unshift(entry);
  streamProjections.length = Math.min(streamProjections.length, STREAM_PROJECTION_LIMIT);
  return entry;
}

function emptyProjection(assistant: boolean): Projection {
  return {
    parts: [],
    trees: assistant ? [] : undefined,
    sessionLinks: [],
    mathLabels: [],
    filePaths: new Set(),
  };
}

const visibleTexts = new WeakMap<
  object,
  {
    markdown: string;
    document: boolean;
    parseLimit: number;
    assistant: boolean;
    streaming: boolean;
    userSkillCommands: VisibleTextOptions["userSkillCommands"];
    visible: VisibleTexts;
  }
>();

export function mathSearchLabel(source: string): string | undefined {
  const label = source.replace(/\s*\\text\s*\{([^{}\\]*)\}\s*/gu, "$1");
  return label === source ? undefined : label.normalize("NFC");
}

function collectVisibleText(tokens: readonly Token[], projection: Projection): void {
  const { parts, trees, sessionLinks, mathLabels, filePaths } = projection;
  let sessionLink: SessionLinkReference | undefined;
  for (const token of tokens) {
    switch (token.type) {
      case "inline":
        collectVisibleText(token.children ?? [], projection);
        break;
      case "link_open": {
        const key = String(token.attrGet("data-session-key") ?? "");
        const href = String(token.attrGet("data-session-href") ?? "");
        const filePath = token.attrGet("data-file-path");
        if (filePath !== null) {
          filePaths.add(String(filePath));
        }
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
      case "math_block": {
        const label = mathSearchLabel(token.content);
        if (label) {
          mathLabels.push(label);
        }
        parts.push(token.content);
        if (token.block) {
          parts.push("\n");
        }
        break;
      }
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
  const parseLimit =
    options.parseLimit ?? (document ? Number.POSITIVE_INFINITY : MARKDOWN_PARSE_LIMIT);
  const assistant = options.assistant === true;
  const streaming = options.streaming === true;
  const cached = cacheOwner && visibleTexts.get(cacheOwner);
  if (
    cached &&
    cached.markdown === markdown &&
    cached.document === document &&
    cached.parseLimit === parseLimit &&
    cached.assistant === assistant &&
    cached.streaming === streaming &&
    cached.userSkillCommands === options.userSkillCommands
  ) {
    return cached.visible;
  }
  let sessionLinks: SessionLinkReference[] = [];
  const texts: string[] = [];
  let sessionTexts: SessionTextPart[][] | undefined;
  let raw = markdown;
  let highlightPending = false;
  let tree: string | undefined;
  const humanMentions = prepared?.humanMentions;
  const mentionSource =
    humanMentions?.length && (document || markdown.length <= parseLimit)
      ? prepareMarkdownHumanMentions(
          markdown,
          humanMentions,
          (parser ??= createMarkdownParser()).utils.normalizeReference,
        )
      : { source: markdown, tokens: [] };
  const normalizedMarkdown = normalizeMarkdownInput(mentionSource.source);
  const truncated =
    document || normalizedMarkdown.length <= MARKDOWN_CHAR_LIMIT
      ? undefined
      : truncateText(normalizedMarkdown, MARKDOWN_CHAR_LIMIT);
  const limitText = truncated?.text ?? normalizedMarkdown;
  const formattedMarkdown = truncated
    ? appendMarkdownTruncationNotice(truncated)
    : normalizedMarkdown;
  const parsedParts: MarkdownVisiblePart[] = [];
  let live: StreamProjection | undefined;
  if (streaming && !document) {
    if (humanMentions?.length) {
      parsedParts.push({ markdown: formattedMarkdown, parseLimit });
    } else {
      live = streamProjection(
        `${assistant}\0${parseLimit}\0${options.userSkillCommands?.length ?? -1}`,
        formattedMarkdown,
      );
      const { boundary } = splitStableStreamingMarkdown(
        formattedMarkdown,
        live.split,
        truncated?.text.length ?? formattedMarkdown.length,
      );
      const tailParseLimit = streamingTailParseLimit(
        parseLimit,
        formattedMarkdown.length - boundary,
      );
      const stableMarkdown = formattedMarkdown.slice(0, boundary);
      const tailMarkdown = formattedMarkdown.slice(boundary);
      if (stableMarkdown) {
        parsedParts.push({ markdown: stableMarkdown, parseLimit, stable: true });
      }
      if (tailMarkdown) {
        parsedParts.push({ markdown: tailMarkdown, parseLimit: tailParseLimit });
      }
      if (parsedParts.length === 0) {
        parsedParts.push({ markdown: formattedMarkdown, parseLimit });
      }
    }
  } else if (limitText.length <= parseLimit && !PLAIN_PROSE.test(limitText)) {
    parsedParts.push({ markdown: formattedMarkdown, parseLimit });
  }
  const partFormattedLength = (part: MarkdownVisiblePart) =>
    Math.min(part.markdown.length, MARKDOWN_CHAR_LIMIT);
  const json =
    parsedParts.length === 1 &&
    parsedParts[0]!.markdown === formattedMarkdown &&
    partFormattedLength(parsedParts[0]!) <= parsedParts[0]!.parseLimit &&
    !PLAIN_PROSE.test(formattedMarkdown)
      ? parseMarkdownJson(formattedMarkdown)
      : null;
  if (json?.root && assistant) {
    tree = renderMarkdownJsonTree(json, "text");
  } else if (parsedParts.length > 0 && !json) {
    const projection = emptyProjection(assistant);
    const { parts, trees } = projection;
    try {
      parser ??= createMarkdownParser();
      const environment = normalizeMarkdownRenderOptions({
        fileLinks: true,
        sessionLinks: true,
        mode: options.mode,
        parseLimit: options.parseLimit,
        humanMentions,
        assistantTranscriptRoleHeaders: assistant,
        skillReferences: transcriptSkillReferences(formattedMarkdown, options.userSkillCommands),
      });
      environment.humanMentionTokens = mentionSource.tokens;
      const markdownParser = parser;
      const parse = (source: string, target: Projection, streamingPrefix = false) =>
        collectVisibleText(
          markdownParser.parse(source, { ...environment, streamingPrefix }),
          target,
        );
      for (const part of parsedParts) {
        if (partFormattedLength(part) > part.parseLimit) {
          parts.push(part.markdown);
        } else if (part.stable && live) {
          let stable = live.stable;
          // Until the highlighter loads, the live reply keeps unrendered code as source.
          if (FENCE_LINE_RE.test(part.markdown) && markdownHighlightingPending()) {
            highlightPending = true;
            const shown = stable && part.markdown.startsWith(stable.markdown) ? stable : undefined;
            parts.push(...(shown?.parts ?? []), part.markdown.slice(shown?.markdown.length ?? 0));
            continue;
          }
          if (stable?.markdown !== part.markdown) {
            const appended = emptyProjection(assistant);
            const reuse = stable && canAppendStreamingMarkdown(stable.markdown, part.markdown);
            if (reuse) {
              parse(part.markdown.slice(stable!.markdown.length), appended, true);
            }
            if (!reuse || hasFileLabelCollision(stable!.filePaths, appended.filePaths)) {
              stable = { ...emptyProjection(assistant), markdown: part.markdown };
              parse(part.markdown, stable, true);
            } else {
              const offset = stable!.parts.length;
              stable!.markdown = part.markdown;
              stable!.parts.push(...appended.parts);
              stable!.trees?.push(
                ...appended.trees!.map(([index, text]): [number, string] => [index + offset, text]),
              );
              stable!.sessionLinks.push(
                ...appended.sessionLinks.map((link) =>
                  Object.assign(link, { start: link.start + offset, end: link.end + offset }),
                ),
              );
              stable!.mathLabels.push(...appended.mathLabels);
              appended.filePaths.forEach((path) => stable!.filePaths.add(path));
            }
            live.stable = stable;
          }
          parts.push(...stable!.parts);
          trees?.push(...stable!.trees!);
          projection.sessionLinks.push(...stable!.sessionLinks.map((link) => ({ ...link })));
          projection.mathLabels.push(...stable!.mathLabels);
        } else if (PLAIN_PROSE.test(part.markdown)) {
          parts.push(part.markdown);
        } else {
          parse(part.markdown, projection);
        }
      }
      sessionLinks = projection.sessionLinks;
      texts.push(...projection.mathLabels);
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
    } catch {}
  }
  if (tree !== undefined && tree !== raw) {
    texts.unshift(tree.normalize("NFC"));
  }
  texts.unshift(raw.normalize("NFC"));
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
  if (cacheOwner && !highlightPending) {
    visibleTexts.set(cacheOwner, {
      markdown,
      document,
      parseLimit,
      assistant,
      streaming,
      userSkillCommands: options.userSkillCommands,
      visible,
    });
  }
  return visible;
}
