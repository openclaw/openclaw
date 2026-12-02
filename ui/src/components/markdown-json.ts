import { createScanner, parseTree, type Node, type ParseError } from "jsonc-parser";
import { escapeHtml } from "../../../src/shared/html-escape.js";
import { t } from "../i18n/index.ts";
import { registerCodeBlocksEnglish } from "../i18n/locales/en-code-blocks.ts";
import { MARKDOWN_PARSE_LIMIT } from "./markdown-render-options.ts";

registerCodeBlocksEnglish();

// Keep the existing auto-JSON budget; bound recursive parser depth and generated DOM too.
const MAX_JSON_CHARS = 20_000;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_TOKENS = 4_000;

export type MarkdownJson = { text: string; root?: Node };

export function parseMarkdownJson(text: string, language = ""): MarkdownJson | null {
  // Above the shared parse limit the message renderer already keeps all text literal.
  if (text.length > MARKDOWN_PARSE_LIMIT || (language && language.toLowerCase() !== "json")) {
    return null;
  }
  const trimmed = text.trim();
  if (!/^(?:\{[\s\S]*\}|\[[\s\S]*\])$/.test(trimmed)) {
    return null;
  }
  // Budget the original source, including surrounding whitespace. JSON-shaped
  // input above the tree budget stays Raw, never interpreted as Markdown.
  if (text.length > MAX_JSON_CHARS) {
    return { text };
  }
  // jsonc-parser preserves ordered duplicate members and offsets, but recurses.
  // Scan before parsing; oversized trees retain complete literal Raw/Copy content.
  const scanner = createScanner(text, true);
  let depth = 0;
  let tokens = 0;
  // The scanner gives whole string tokens, so braces inside strings never affect depth.
  // EOF has an empty span; no runtime import of the package's ambient const enums is needed.
  for (scanner.scan(); scanner.getTokenLength() > 0; scanner.scan()) {
    const delimiter = text[scanner.getTokenOffset()];
    if (delimiter === "{" || delimiter === "[") {
      depth += 1;
    }
    if (delimiter === "}" || delimiter === "]") {
      depth -= 1;
    }
    if (depth > MAX_JSON_DEPTH || ++tokens > MAX_JSON_TOKENS) {
      try {
        JSON.parse(text);
        return { text };
      } catch {
        return null;
      }
    }
  }
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  return root && errors.length === 0 ? { text, root } : null;
}

export function renderMarkdownJsonTree(
  { text, root }: MarkdownJson,
  format: "html" | "text" = "html",
): string {
  if (!root) {
    return format === "text" ? text : "";
  }
  const literal = (node: Node, className: string) => {
    const source = text.slice(node.offset, node.offset + node.length);
    return format === "text" ? source : `<span class="${className}">${escapeHtml(source)}</span>`;
  };
  const renderNode = (node: Node, depth: number, prefix = "", suffix = ""): string => {
    const children = node.children ?? [];
    const type = node.type;
    const array = type === "array";
    if ((type !== "object" && !array) || children.length === 0) {
      const tone = type === "string" || type === "null" ? type : "literal";
      return prefix + literal(node, `code-block-json-value--${tone}`) + suffix;
    }
    const opening = array ? "[" : "{";
    const closing = array ? "]" : "}";
    const rows = children
      .map((child, index) => {
        const property = child.type === "property";
        const key = property ? child.children?.[0] : undefined;
        const value = property ? child.children?.[1] : child;
        // Only an error-free AST reaches rendering; properties own a key and value.
        if (!value) {
          return "";
        }
        const label = key ? `${literal(key, "code-block-json-key")}: ` : "";
        const row = renderNode(value, depth + 1, label, index + 1 < children.length ? "," : "");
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
