import MarkdownIt, {
  type MarkdownIt as MarkdownItParser,
  type StateCore,
  type Token,
} from "markdown-it";
import markdownItCjkFriendly from "markdown-it-cjk-friendly";
import { escapeHtml } from "../../../src/shared/html-escape.js";
import { readLeadingPluginMention } from "../lib/chat/plugin-mentions.ts";
import { SKILL_REFERENCE_TOKEN } from "../lib/chat/skill-reference-token.ts";
import { ensureSentCommandGlyph, isIconName } from "./command-glyph.ts";
import { fileKindForPath, shortestFileLabels } from "./file-kind.ts";
import { isGitHubHost } from "./github-link-eligibility.ts";
import {
  decodeGitHubPathSegment,
  formatGitHubItemReference,
  parseGitHubItemPath,
} from "./github-link-target.ts";
import type { IconName } from "./icon-data.ts";
import { installAssistantTranscriptRoleMarkdown } from "./markdown-assistant-transcript.ts";
import { markdownCodeBlockCopyText, renderMarkdownCodeBlock } from "./markdown-code-blocks.ts";
import { installMarkdownDetails } from "./markdown-details.ts";
import {
  isHostLocalMarkdownFileHref,
  MARKDOWN_FILE_LINK_SCAN_RE,
  parseMarkdownFileLinkTarget,
  parseMarkdownDocumentFileLinkTarget,
  splitMarkdownFileLineSuffix,
} from "./markdown-file-links.ts";
import { installMarkdownGitHubRefs } from "./markdown-github-refs.ts";
import { installMarkdownHumanMentions } from "./markdown-human-mentions.ts";
import { hasMarkdownLinkBoundaries } from "./markdown-link-boundary.ts";
import { installMarkdownMath } from "./markdown-math.ts";
import type { MarkdownRenderEnv } from "./markdown-render-options.ts";
import { installMarkdownSessionLinks } from "./markdown-session-links.ts";
import { installMarkdownTables } from "./markdown-tables.ts";
import {
  markdownInlineChildren,
  replaceMarkdownProseMatches,
  replaceMarkdownTextMatches,
} from "./markdown-text-replacements.ts";
import { installMarkdownWindowsPaths } from "./markdown-windows-paths.ts";

const AUDIO_TRANSCRIPT_PREFIXES = [
  '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "',
  '[Audio transcript (machine-generated, untrusted)]: "',
];

const HEX_COLOR_RE = /#[\da-f]{6}(?![\da-f])/gi;

const DISALLOWED_LINK_SCHEME_RE = /^(?!(?:https?|mailto):)[a-z][a-z0-9+.-]*:/i;
const CJK_CHARACTER_RE =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60]/;

const GITHUB_LINK_CLASS = "markdown-github-link";
const BARE_URL_CLASS = "markdown-bare-url";
const CODE_SPAN_URL_BREAK_RE = /[\s\p{Cc}]/u;
const FILE_REFERENCE_MARKER_RE = /[/\\:]/;

type MarkdownFileLinkDecoration = {
  path: string;
  reference: string;
  applyLabel: (label: string) => void;
};

const PROGRESS_HTML_RE = /^(?:<progress(?:\s[^<>]*)?>\s*(?:<\/progress>)?|<\/progress>)$/iu;

/** A leading skill invocation is only the opening text of the first paragraph.
 * Escapes, links, code, headings, quotes and lists never begin with that text. */
function replaceLeadingSkillCommand(
  state: StateCore,
  literal: string,
  label: string,
  icon?: IconName,
) {
  const [open, inline] = state.tokens;
  const first = inline?.children?.[0];
  if (
    open?.type !== "paragraph_open" ||
    inline?.type !== "inline" ||
    first?.type !== "text" ||
    !first.content.startsWith(literal)
  ) {
    return;
  }
  const rest = first.content.slice(literal.length);
  if (rest && !/^\s/u.test(rest)) {
    return;
  }
  const replacement: Token[] = [];
  const prefix = /^\/skill[ \t]+/iu.exec(literal)?.[0];
  if (prefix) {
    const command = new state.Token("text", "", 0);
    command.content = prefix;
    replacement.push(command);
  }
  const chip = new state.Token("skill_reference", "", 0);
  chip.content = label;
  chip.markup = literal;
  chip.info = icon ?? "";
  replacement.push(chip);
  if (rest) {
    const suffix = new state.Token("text", "", 0);
    suffix.content = rest;
    replacement.push(suffix);
  }
  inline.children!.splice(0, 1, ...replacement);
}

function renderRawMarkdownHtml(
  tokens: readonly Token[],
  index: number,
  progressBars: boolean,
  block: boolean,
): string {
  const token = tokens[index];
  if (!token) {
    return "";
  }
  const content = token.content;
  if (progressBars) {
    return PROGRESS_HTML_RE.test(content.trim()) ? content : "";
  }
  if (/^<br\s*\/?>$/iu.test(content.trim())) {
    return block ? "<br>\n" : "<br>";
  }
  return escapeHtml(content) + (block ? "\n" : "");
}

function linkLabelText(children: readonly Token[], openIndex: number): string {
  let label = "";
  for (let cursor = openIndex + 1; cursor < children.length; cursor++) {
    const token = children[cursor];
    if (!token || token.type === "link_close") {
      break;
    }
    if (token.type === "text" || token.type === "code_inline") {
      label += token.content;
    }
  }
  return label.trim();
}

function decorateFileLink(token: Token, target: { path: string; line: number | null }): void {
  token.attrJoin("class", "markdown-file-link");
  token.attrSet("role", "button");
  token.attrSet("tabindex", "0");
  token.attrSet("data-file-path", target.path);
  token.attrSet("data-file-kind", fileKindForPath(target.path));
  if (target.line !== null) {
    token.attrSet("data-file-line", String(target.line));
  }
}

function parseWebLinkHref(href: string): URL | null {
  const url = URL.parse(href);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : null;
}

function formatGitHubLinkLabel(url: URL): string {
  const segments = url.pathname.split("/").filter(Boolean);
  const path = segments.map((segment) => decodeGitHubPathSegment(segment) ?? segment);
  if (path.length === 2) {
    return path.join("/");
  }
  if ((segments[2] === "blob" || segments[2] === "tree") && segments.length > 4) {
    const basename = decodeGitHubPathSegment(segments.at(-1)!);
    if (basename) {
      return segments[2] === "tree" ? path.slice(0, 2).join("/") + "/…/" + basename : basename;
    }
  }
  return ["github.com", ...path].join("/");
}

export function createMarkdownParser(
  isHostFileHref = isHostLocalMarkdownFileHref,
): MarkdownItParser {
  const markdownParser = new MarkdownIt({
    html: true,
    breaks: true,
    linkify: true,
  });
  markdownParser.use(markdownItCjkFriendly);
  markdownParser.enable("strikethrough");
  markdownParser.block.ruler.before(
    "reference",
    "audio_transcript",
    (state, startLine, _endLine, silent) => {
      if ((state.sCount[startLine] ?? 0) - state.blkIndent >= 4) {
        return false;
      }
      const start = (state.bMarks[startLine] ?? 0) + (state.tShift[startLine] ?? 0);
      const end = state.eMarks[startLine] ?? state.src.length;
      const line = state.src.slice(start, end);
      if (!AUDIO_TRANSCRIPT_PREFIXES.some((prefix) => line.startsWith(prefix))) {
        return false;
      }
      if (silent) {
        return true;
      }
      state.push("paragraph_open", "p", 1).map = [startLine, startLine + 1];
      const inline = state.push("inline", "", 0);
      inline.content = `\\${line}`;
      inline.map = [startLine, startLine + 1];
      inline.children = [];
      state.push("paragraph_close", "p", -1);
      state.line = startLine + 1;
      return true;
    },
    { alt: ["reference"] },
  );
  installAssistantTranscriptRoleMarkdown(markdownParser);
  installMarkdownDetails(markdownParser);
  installMarkdownMath(markdownParser);
  installMarkdownTables(markdownParser);
  installMarkdownWindowsPaths(markdownParser);

  markdownParser.linkify.set({ fuzzyLink: false });

  for (const schema of ["http:", "https:"]) {
    markdownParser.linkify.add(schema, {
      validate(text, pos, self) {
        const pattern = self.re.get_http_validator();
        const quote = text.indexOf('"', pos);
        pattern.lastIndex = pos;
        const match = pattern.exec(quote < 0 ? text : text.slice(0, quote))?.[0] ?? "";
        const github =
          /^\/\/(?:www\.)?github\.com(?::\d+)?\/[\w-]+(?:\/[\w.-]+(?:\/(?:(?:issues|pull)\/\d+|commit\/[\da-f]+)\/?)?)?(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\uFF01-\uFF60])/iu.exec(
            match,
          );
        return github?.[0].length ?? match.length;
      },
    });
  }

  markdownParser.linkify.add("www", {
    validate(text, pos) {
      const tail = text.slice(pos);
      const match = tail.match(
        /^\.(?:[a-zA-Z0-9-]+\.?)+[^\s<\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60]*/,
      );
      if (!match) {
        return 0;
      }
      let length = match[0].length;

      const balancePairs: Record<string, string> = {
        ")": "(",
        "]": "[",
        "}": "{",
        '"': '"',
        "'": "'",
      };

      const counts: Record<string, number> = {};
      for (const character of match[0]) {
        counts[character] = (counts[character] ?? 0) + 1;
      }

      while (length > 0) {
        const character = tail.charAt(length - 1);
        if (/[?!.,:*_~]/.test(character)) {
          length--;
          continue;
        }
        if (character === ";") {
          const index = tail.lastIndexOf("&", length - 1);
          if (/^&[a-zA-Z0-9]+;$/.test(tail.slice(index, length))) {
            length = index;
            continue;
          }
          break;
        }
        const open = balancePairs[character];
        if (
          open !== undefined &&
          (open === character
            ? counts[character]! % 2 !== 0
            : counts[character]! > (counts[open] ?? 0))
        ) {
          counts[character]!--;
          length--;
          continue;
        }
        break;
      }
      return length;
    },
    normalize(match) {
      match.url = "http://" + match.url;
    },
  });

  markdownParser.validateLink = () => true;

  markdownParser.core.ruler.after("linkify", "file-links", (state) => {
    const env = state.env as Partial<MarkdownRenderEnv>;
    const decorations: MarkdownFileLinkDecoration[] = [];
    const fileLinkTokens = (
      label: Token,
      target: { path: string; line: number | null },
      reference: string,
    ): Token[] => {
      const open = new state.Token("link_open", "a", 1);
      const close = new state.Token("link_close", "a", -1);
      open.markup = "file-link";
      close.markup = "file-link";
      decorateFileLink(open, target);
      decorations.push({
        path: target.path,
        reference,
        applyLabel: (text) => {
          label.content = text;
          if (text !== reference) {
            open.attrSet("title", reference);
          }
        },
      });
      return [open, label, close];
    };
    for (const children of markdownInlineChildren(state.tokens)) {
      let openLink: Token | undefined;
      for (let index = 0; index < children.length; index++) {
        const token = children[index];
        if (!token) {
          continue;
        }
        if (token.type === "link_open") {
          const href = String(token.attrGet("href") ?? "");
          if (
            href &&
            (env.fileLinks || env.documentFileLinks) &&
            !token.attrGet("data-session-href") &&
            !token.attrGet("data-template-package")
          ) {
            let decodedHref = href;
            let localTarget: { path: string; line: number | null } | null | undefined;
            try {
              if (/^(?:file:|sandbox:\/(?!\/))/i.test(href)) {
                localTarget = null;
                const url = new URL(href.replace(/^sandbox:/i, "file://"));
                const { path: encoded, line } = splitMarkdownFileLineSuffix(url.pathname);
                const path = decodeURIComponent(encoded).replace(/^\/(?=[A-Za-z]:\/)/, "");
                if (
                  /^(localhost)?$/i.test(url.hostname) &&
                  !/%2f|%5c/i.test(encoded) &&
                  !/\p{Cc}|(^|[\\/])\.{0,2}$|[\\/]\.\.?(?=[\\/])/u.test(path)
                ) {
                  decodedHref = path;
                  localTarget = { path, line };
                }
              } else {
                decodedHref = decodeURIComponent(href);
              }
            } catch {}
            if (env.documentFileLinks === "select" || !decodedHref.includes("://")) {
              const documentTarget = env.documentFileLinks
                ? parseMarkdownDocumentFileLinkTarget(
                    href,
                    env.documentFileLinks === "select" ? "select" : "read",
                  )
                : null;
              const target =
                documentTarget ??
                (env.fileLinks
                  ? localTarget !== undefined
                    ? localTarget
                    : (parseMarkdownFileLinkTarget(decodedHref, { authored: true }) ??
                      (isHostFileHref(decodedHref)
                        ? splitMarkdownFileLineSuffix(decodedHref.trim())
                        : null))
                  : null);
              if (target) {
                token.attrs = token.attrs?.filter(([name]) => name !== "href") ?? null;
                decorateFileLink(token, target);
                if (documentTarget) {
                  token.attrSet("data-file-document-relative", "true");
                }
                const reference = decodedHref.trim();
                if (linkLabelText(children, index) !== reference) {
                  token.attrSet("title", reference);
                }
              }
            }
          }
          token.hidden =
            DISALLOWED_LINK_SCHEME_RE.test(String(token.attrGet("href") ?? "")) ||
            (env.relativeLinks === false && !href.startsWith("//") && !URL.canParse(href));
          openLink = token;
          continue;
        }
        if (token.type === "link_close") {
          token.hidden = openLink?.hidden ?? false;
          openLink = undefined;
          continue;
        }
        if (openLink || !env.fileLinks) {
          continue;
        }
        if (token.type === "code_inline") {
          const target = parseMarkdownFileLinkTarget(token.content);
          if (target) {
            children.splice(index, 1, ...fileLinkTokens(token, target, token.content.trim()));
            index += 2;
          }
          continue;
        }
        if (token.type !== "text" || !FILE_REFERENCE_MARKER_RE.test(token.content)) {
          continue;
        }

        MARKDOWN_FILE_LINK_SCAN_RE.lastIndex = 0;
        index = replaceMarkdownTextMatches(
          state,
          children,
          index,
          MARKDOWN_FILE_LINK_SCAN_RE,
          (match) => {
            const matchIndex = match.index;
            const matched = match[0];
            const matchEnd = matchIndex + matched.length;
            if (!hasMarkdownLinkBoundaries(token.content, matchIndex, matchEnd)) {
              return null;
            }
            const target = parseMarkdownFileLinkTarget(matched);
            if (!target) {
              return null;
            }
            const label = new state.Token("text", "", 0);
            return fileLinkTokens(label, target, matched);
          },
        );
      }
    }
    const labels = shortestFileLabels(decorations.map((decoration) => decoration.path));
    for (const decoration of decorations) {
      const label = labels.get(decoration.path) ?? decoration.path;
      decoration.applyLabel(label + decoration.reference.slice(decoration.path.length));
    }
  });

  installMarkdownSessionLinks(markdownParser);

  markdownParser.core.ruler.after("linkify", "web-link-classes", (state) => {
    const paragraph = state.tokens.at(-3);
    const tail = state.tokens.at(-2);
    for (const children of markdownInlineChildren(state.tokens)) {
      let footer =
        state.env.mode === "message" &&
        !state.env.streamingPrefix &&
        paragraph?.type === "paragraph_open" &&
        paragraph.level === 0 &&
        tail?.children === children;
      const links = [];
      const repositories = new Set<string>();
      let items = 0;
      for (let index = 0; index < children.length; index++) {
        let open = children[index]!;
        if (open.type === "code_inline") {
          const content = open.content;
          const url = CODE_SPAN_URL_BREAK_RE.test(content) ? null : parseWebLinkHref(content);
          if (url && isGitHubHost(url.hostname)) {
            const label = new state.Token("text", "", 0);
            label.content = content;
            open = new state.Token("link_open", "a", 1);
            open.markup = "autolink";
            open.attrSet("href", content);
            children.splice(index, 1, open, label, new state.Token("link_close", "a", -1));
          }
        }
        if (open.type !== "link_open") {
          footer &&=
            open.type === "softbreak" ||
            open.type === "hardbreak" ||
            (open.type === "text" && /^[\s,·]*$/u.test(open.content));
          continue;
        }
        let end = index + 1;
        let label: Token | undefined;
        while (children[end]!.type !== "link_close") {
          const token = children[end]!;
          footer &&= token.type !== "image";
          if (
            !label &&
            (token.type === "text" || token.type === "code_inline") &&
            token.content.trim()
          ) {
            label = token;
          }
          end++;
        }
        const href = String(open.attrGet("href") ?? "");
        const url = parseWebLinkHref(href);
        const github = url && isGitHubHost(url.hostname);
        if (url && !github && label && state.env.linkFavicons) {
          const favicon = new state.Token("link_favicon", "img", 0);
          favicon.meta = { hostname: url.hostname };
          children.splice(index + 1, 0, favicon);
          end++;
        }
        const content = children.slice(index, end + 1);
        footer &&= Boolean(url);
        if (url) {
          const item = github ? parseGitHubItemPath(url) : null;
          links.push({ content, url, label, item });
          if (item && url.href.startsWith("https://github.com/")) {
            items++;
            repositories.add(`${item.owner}/${item.repo}`.toLowerCase());
          }
        }
        index = end;
      }
      footer &&= items >= 2;
      if (footer) {
        children.length = 0;
      }
      const comma = new state.Token("text", "", 0);
      comma.content = ", ";
      for (const { content, url, item, label } of links) {
        const open = content[0]!;
        const github = isGitHubHost(url.hostname);
        const generated = ["linkify", "autolink"].includes(open.markup);
        if (generated) {
          open.attrJoin("class", BARE_URL_CLASS);
        }
        const preview = item && url.href.startsWith("https://github.com/");
        const compact = footer && links.length >= 5 && preview;
        if (github && label) {
          open.attrJoin("class", GITHUB_LINK_CLASS);
          const reference = item ? formatGitHubItemReference(item) : "";
          const chip =
            item &&
            (compact ||
              generated ||
              (content.length === 3 &&
                label.type === "text" &&
                [`#${item.number}`, reference].includes(label.content)));
          if (chip) {
            open.attrJoin("class", "markdown-github-item");
            open.attrSet("data-github-kind", item.kind);
            if (compact) {
              const title = content.map((token) => token.content).join("");
              label.type = "text";
              label.tag = "";
              content.splice(1, content.length - 2, label);
              label.content = repositories.size === 1 ? `#${item.number}` : reference;
              open.attrSet("aria-label", `${label.content}: ${title}`);
            } else {
              label.content = reference;
            }
          } else if (generated) {
            label.content = formatGitHubLinkLabel(url);
          }
          if (!preview && (generated || chip)) {
            open.attrSet("title", String(open.attrGet("href")));
          }
        }
        if (footer) {
          if (children.length) {
            children.push(comma);
          }
          children.push(...content);
        }
      }
      for (let index = 0; index < children.length; index++) {
        const token = children[index]!;
        if (token.type !== "link_open" || token.markup !== "linkify") {
          continue;
        }
        const textToken = children[index + 1]!;
        const displayText = textToken.content;
        let end = displayText.length;
        while (end > 0 && CJK_CHARACTER_RE.test(displayText[end - 1]!)) {
          end--;
        }
        if (end === 0 || end === displayText.length) {
          continue;
        }
        const trimmed = displayText.slice(0, end);
        const href = String(token.attrGet("href") ?? "");
        const prefix = href.indexOf(displayText);
        token.attrSet("href", (prefix > 0 ? href.slice(0, prefix) : "") + trimmed);
        textToken.content = trimmed;
        const suffixToken = new state.Token("text", "", 0);
        suffixToken.content = displayText.slice(end);
        children.splice(index + 3, 0, suffixToken);
      }
    }
  });

  installMarkdownGitHubRefs(markdownParser);

  markdownParser.core.ruler.after("inline", "task-lists", (state) => {
    for (const [index, inline] of state.tokens.entries()) {
      const listItem = state.tokens[index - 2];
      const children = inline.children;
      const firstChild = children?.[0];
      if (
        inline.type !== "inline" ||
        state.tokens[index - 1]?.type !== "paragraph_open" ||
        listItem?.type !== "list_item_open" ||
        !/^\[[ xX]\] /.test(inline.content) ||
        !children ||
        !firstChild
      ) {
        continue;
      }
      const checkbox = new state.Token("html_inline", "", 0);
      const checked = inline.content[1] !== " " ? ' checked=""' : "";
      checkbox.content = `<input class="task-list-item-checkbox"${checked} disabled="" type="checkbox">`;
      checkbox.meta = { taskListPlugin: true };
      firstChild.content = firstChild.content.slice(3);
      children.unshift(checkbox);
      inline.content = inline.content.slice(3);
      listItem.attrSet("class", "task-list-item");
      for (let parent = index - 3; parent >= 0; parent--) {
        const token = state.tokens[parent];
        if (token?.level === listItem.level - 1) {
          token.attrSet("class", "contains-task-list");
          break;
        }
      }
    }
  });

  markdownParser.renderer.rules.html_block = (tokens, index, _options, env) =>
    renderRawMarkdownHtml(tokens, index, env?.progressBars === true, true);
  markdownParser.renderer.rules.html_inline = (tokens, index, _options, env) => {
    const token = tokens[index];
    return token?.meta?.taskListPlugin === true
      ? token.content
      : renderRawMarkdownHtml(tokens, index, env?.progressBars === true, false);
  };
  markdownParser.renderer.rules.link_favicon = (tokens, index) => {
    const hostname: unknown = tokens[index]?.meta?.hostname;
    return typeof hostname === "string"
      ? `<img class="markdown-link-favicon" data-link-favicon-host="${escapeHtml(hostname)}" width="16" height="16" loading="lazy" decoding="async" alt="" role="presentation">`
      : "";
  };
  markdownParser.renderer.rules.fence = markdownParser.renderer.rules.code_block = (
    tokens,
    index,
    _options,
    env,
  ) => {
    const token = tokens[index];
    if (!token) {
      return "";
    }
    const fenced = token.type === "fence";
    const language = fenced ? token.info.trim().split(/\s+/)[0] || "" : "";
    const openFence =
      fenced &&
      env?.streamingOpenFence === true &&
      tokens.findLastIndex(({ nesting }) => nesting !== -1) === index;
    const code = renderMarkdownCodeBlock(token.content, language, env, {
      copyText: markdownCodeBlockCopyText(token.content),
      highlight: !openFence,
    });
    return language.toLowerCase() === "mermaid" && !openFence
      ? `<div class="markdown-mermaid">${code}</div>`
      : code;
  };
  installMarkdownHumanMentions(markdownParser);
  markdownParser.core.ruler.before("text_join", "skill-references", (state) => {
    // SAFETY: Markdown render options are supplied by markdown.ts.
    const references = (state.env as Partial<MarkdownRenderEnv> | undefined)?.skillReferences;
    if (!references?.length) {
      return;
    }
    const labels = new Map(references.map(([literal, label]) => [literal, label]));
    const icons = new Map(references.map(([literal, , icon]) => [literal, icon]));
    const leading = references.find(([literal]) => literal.startsWith("/"));
    if (leading) {
      replaceLeadingSkillCommand(state, ...leading);
      return;
    }
    replaceMarkdownProseMatches(state, "$", SKILL_REFERENCE_TOKEN, (match) => {
      const literal = match[0].replace(/:+$/u, "");
      const label = labels.get(literal);
      if (!label) {
        return null;
      }
      const chip = new state.Token("skill_reference", "", 0);
      chip.content = label;
      chip.markup = literal;
      chip.info = icons.get(literal) ?? "";
      const punctuation = match[0].slice(literal.length);
      if (!punctuation) {
        return [chip];
      }
      const suffix = new state.Token("text", "", 0);
      suffix.content = punctuation;
      return [chip, suffix];
    });
  });
  markdownParser.core.ruler.before("text_join", "plugin-references", (state) => {
    // SAFETY: Markdown render options are supplied by markdown.ts.
    if (!(state.env as Partial<MarkdownRenderEnv> | undefined)?.pluginReferences) {
      return;
    }
    const [open, inline] = state.tokens;
    const first = inline?.children?.[0];
    if (open?.type !== "paragraph_open" || inline?.type !== "inline" || first?.type !== "text") {
      return;
    }
    // Same rule as the plugin prompt slot; a leading agent or person mention is masked
    // before parsing, so it never reads as a plugin here.
    const mention = readLeadingPluginMention(first.content);
    if (!mention) {
      return;
    }
    const chip = new state.Token("plugin_reference", "", 0);
    chip.attrSet("plugin-id", mention.pluginId);
    chip.content = first.content.slice(0, mention.end);
    const rest = new state.Token("text", "", 0);
    rest.content = first.content.slice(mention.end);
    inline.children!.splice(0, 1, chip, rest);
  });
  markdownParser.renderer.rules.plugin_reference = (tokens, index) => {
    const token = tokens[index]!;
    const pluginId = String(token.attrGet("plugin-id") ?? "");
    return `<openclaw-plugin-reference plugin-id="${escapeHtml(pluginId)}" label="${escapeHtml(token.content)}">${escapeHtml(token.content)}</openclaw-plugin-reference>`;
  };
  markdownParser.renderer.rules.skill_reference = (tokens, index) => {
    const token = tokens[index]!;
    // The glyph matches the menu row and composer pill that offered this command.
    const icon = isIconName(token.info) ? token.info : undefined;
    if (icon) {
      ensureSentCommandGlyph(icon);
    }
    return `<span class="chat-skill-reference"${icon ? ` data-skill-icon="${escapeHtml(icon)}"` : ""} title="${escapeHtml(token.markup)}">${escapeHtml(token.content)}</span>`;
  };
  markdownParser.core.ruler.before("text_join", "hex-colors", (state) => {
    if (state.env.mode !== "message") {
      return;
    }
    let hasPalette = false;
    replaceMarkdownProseMatches(state, "#", HEX_COLOR_RE, (match) => {
      const end = match.index + match[0].length;
      if (
        !hasMarkdownLinkBoundaries(match.input, match.index, end) ||
        /^[.-]\w/u.test(match.input.slice(end))
      ) {
        return null;
      }
      const color = new state.Token("hex_color", "", 0);
      color.content = match[0];
      if (!hasPalette && /[a-f]/i.test(color.content)) {
        hasPalette = true;
        color.markup = "hex-palette";
      }
      return [color];
    });
    state.env.hexPalette ??= hasPalette;
  });
  markdownParser.renderer.rules.hex_color = (tokens, index, _options, env) => {
    const token = tokens[index]!;
    const color = token.content;
    const palette = env?.hexPalette;
    if (!palette || (typeof palette === "function" && !palette(color))) {
      return color;
    }
    const image = encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path fill="${color}" d="M0 0h16v16H0z"/></svg>`,
    );
    const liveClass = palette === "stream" ? ` ${token.markup || "hex-pending"}` : "";
    return `<span class="markdown-hex-color${liveClass}"><img class="markdown-hex-color__swatch" src="data:image/svg+xml,${image}" alt="" aria-hidden="true">${color}</span>`;
  };
  return markdownParser;
}
