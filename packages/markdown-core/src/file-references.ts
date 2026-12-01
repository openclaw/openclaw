import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";
import { extractMarkdownBody } from "./frontmatter.js";

type MarkdownNode = ReturnType<typeof fromMarkdown>["children"][number];
type MarkdownFileReference = { kind: "link" | "path"; line: number; target: string };

// A complete, directory-qualified filename. Commands, globs and placeholders are examples.
const NAMED_PATH = /^(?:[\w.@-]+\/)+[\w.@-]+\.[\w-]+(?:#[\w.-]+)?$/u;
const SKILL_PATH = /^(?:\{baseDir\}|\.\.)\/(?:[\w.@-]+\/)*[\w.@-]+(?:#[\w.-]+)?$/u;
const OTHER_ROOT_QUALIFIER =
  /\b(?:that|another)\s+(?:directory|checkout|repository|skill)['’]s\s*$/iu;

export function findMarkdownFileReferences(source: string): MarkdownFileReference[] {
  const body = extractMarkdownBody(source);
  const lineOffset = source.split(/\r\n?|\n/u).length - body.split("\n").length;
  const references: MarkdownFileReference[] = [];

  function addPath(target: string, line: number, precedingText: string): void {
    if (
      (SKILL_PATH.test(target) || NAMED_PATH.test(target)) &&
      (target.startsWith("{baseDir}/") || !OTHER_ROOT_QUALIFIER.test(precedingText))
    ) {
      references.push({ kind: "path", line, target });
    }
  }

  function visit(node: MarkdownNode, linkLabel = false, precedingText = ""): void {
    const line = lineOffset + (node.position?.start.line ?? 1);
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      references.push({ kind: "link", line, target: node.url });
    } else if (!linkLabel && node.type === "inlineCode") {
      addPath(node.value, line, precedingText);
    } else if (!linkLabel && node.type === "text") {
      // Count authored line breaks. Markdown entities can decode to additional newlines.
      const text = node.position
        ? body.slice(node.position.start.offset, node.position.end.offset)
        : node.value;
      let beforeLine = "";
      for (const [offset, rawLine] of text.split("\n").entries()) {
        const decoded = decodeString(rawLine);
        for (const { 0: word, index } of decoded.matchAll(/\S+/gu)) {
          const target = word.replace(/^[(“"']+|[.,;:!)”"']+$/gu, "");
          addPath(target, line + offset, beforeLine + decoded.slice(0, index));
        }
        beforeLine += decoded + "\n";
      }
    }
    if ("children" in node) {
      // Link labels can contain images but need not name the destination file.
      const inLabel = linkLabel || node.type === "link" || node.type === "linkReference";
      let previousText = "";
      for (const child of node.children) {
        visit(child, inLabel, previousText);
        previousText = child.type === "text" ? child.value : "";
      }
    }
  }

  for (const node of fromMarkdown(body).children) {
    visit(node);
  }
  return references;
}
