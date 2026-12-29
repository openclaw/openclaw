import { escapeHtml } from "../../../src/shared/html-escape.js";
import { t } from "../i18n/index.ts";
import { registerCodeBlocksEnglish } from "../i18n/locales/en-code-blocks.ts";
import { MARKDOWN_PARSE_LIMIT } from "./markdown-render-options.ts";

registerCodeBlocksEnglish();

const MAX_JSON_CHARS = 20_000;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_TOKENS = 4_000;
const JSON_TOKEN = /"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

type JsonNode = { offset: number; source: string; key?: string; children?: JsonNode[] };

export type MarkdownJson = { text: string; root?: JsonNode };

export function parseMarkdownJson(
  text: string,
  language = "",
  limit = MARKDOWN_PARSE_LIMIT,
): MarkdownJson | null {
  if (text.length > limit || (language && language.toLowerCase() !== "json")) {
    return null;
  }
  const trimmed = text.trim();
  if (!/^(?:\{[\s\S]*\}|\[[\s\S]*\])$/.test(trimmed)) {
    return null;
  }
  if (text.length > MAX_JSON_CHARS) {
    return { text };
  }
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const top: JsonNode[] = [];
  const open: JsonNode[] = [];
  let siblings = top;
  let key: string | undefined;
  let tokens = 0;
  for (const { 0: token, index } of text.matchAll(JSON_TOKEN)) {
    if (++tokens > MAX_JSON_TOKENS) {
      return { text };
    }
    if (token === ":") {
      key = siblings.pop()?.source;
    } else if (token === "}" || token === "]") {
      const closed = open.pop();
      if (closed) {
        closed.source = text.slice(closed.offset, index + 1);
      }
      siblings = open.at(-1)?.children ?? top;
    } else if (token !== ",") {
      const node: JsonNode = { offset: index, source: token, key };
      key = undefined;
      siblings.push(node);
      if (token === "{" || token === "[") {
        if (open.push(node) > MAX_JSON_DEPTH) {
          return { text };
        }
        siblings = node.children = [];
      }
    }
  }
  return { text, root: top[0] };
}

export function renderMarkdownJsonTree(
  { text, root }: MarkdownJson,
  format: "html" | "text" = "html",
): string {
  if (!root) {
    return format === "text" ? text : "";
  }
  const literal = (source: string, className: string) =>
    format === "text" ? source : `<span class="${className}">${escapeHtml(source)}</span>`;
  const renderNode = (node: JsonNode, depth: number, prefix = "", suffix = ""): string => {
    const { source, children } = node;
    if (!children?.length) {
      const tone = source === "null" ? source : source.startsWith('"') ? "string" : "literal";
      return prefix + literal(source, `code-block-json-value--${tone}`) + suffix;
    }
    const array = source.startsWith("[");
    const opening = array ? "[" : "{";
    const closing = array ? "]" : "}";
    const rows = children
      .map((child, index) => {
        const label = child.key ? `${literal(child.key, "code-block-json-key")}: ` : "";
        const row = renderNode(child, depth + 1, label, index + 1 < children.length ? "," : "");
        return format === "text" ? row : `<div class="code-block-json-row">${row}</div>`;
      })
      .join(format === "text" ? "\n" : "");
    if (format === "text") {
      return `${prefix}${opening}\n${rows}\n${closing}${suffix}`;
    }
    const summary = t(
      array
        ? children.length === 1
          ? "chat.codeBlock.jsonArrayItem"
          : "chat.codeBlock.jsonArrayItems"
        : "chat.codeBlock.jsonObjectKeys",
      { count: String(children.length) },
    );
    return `<details class="code-block-json-node"${depth < 2 ? " open" : ""}><summary>${prefix}<span class="code-block-json-node-opening">${opening}</span><span class="code-block-json-node-summary">${escapeHtml(summary)}${suffix}</span></summary><div class="code-block-json-children">${rows}</div><span class="code-block-json-bracket">${closing}${suffix}</span></details>`;
  };
  const tree = renderNode(root, 0);
  return format === "text"
    ? tree
    : `<div class="code-block-json-tree" data-markdown-key="json-tree">${tree}</div>`;
}

export function renderMarkdownJsonModes(): string {
  return `<div class="code-block-json-modes" data-markdown-key="json-modes" role="group" aria-label="${escapeHtml(t("chat.codeBlock.jsonView"))}">${(["tree", "raw"] as const).map((mode) => `<button type="button" class="code-block-json-mode" data-json-mode="${mode}" aria-pressed="${mode === "tree"}">${escapeHtml(t(mode === "tree" ? "chat.codeBlock.jsonTree" : "chat.codeBlock.jsonRaw"))}</button>`).join("")}</div>`;
}
