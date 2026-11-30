import { fromMarkdown } from "mdast-util-from-markdown";
import { extractMarkdownBody } from "./frontmatter.js";

type MarkdownNode = ReturnType<typeof fromMarkdown>["children"][number];
type MarkdownFileReference = { kind: "link" | "path"; line: number; target: string };

// A complete, directory-qualified filename. Commands, globs and placeholders are examples.
const NAMED_PATH = /^(?:\{baseDir\}|[\w.@-]+)(?:\/[\w.@-]+)*\/[\w.@-]+\.[\w-]+(?:#[\w.-]+)?$/u;
const OTHER_ROOT_QUALIFIER =
  /\b(?:that|another)\s+(?:directory|checkout|repository|skill)['’]s\s*$/iu;

export function findMarkdownFileReferences(source: string): MarkdownFileReference[] {
  const body = extractMarkdownBody(source);
  const lineOffset = source.split(/\r\n?|\n/u).length - body.split("\n").length;
  const references: MarkdownFileReference[] = [];

  function addPath(target: string, line: number, precedingText: string): void {
    if (NAMED_PATH.test(target) && !OTHER_ROOT_QUALIFIER.test(precedingText)) {
      references.push({ kind: "path", line, target });
    }
  }

  function visit(node: MarkdownNode, linkLabel = false, precedingText = ""): void {
    let line = lineOffset + (node.position?.start.line ?? 1);
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      references.push({ kind: "link", line, target: node.url });
    } else if (!linkLabel && node.type === "inlineCode") {
      addPath(node.value, line, precedingText);
    } else if (!linkLabel && node.type === "text") {
      for (const { 0: word, index } of node.value.matchAll(/\n|\S+/gu)) {
        if (word === "\n") {
          line++;
        } else {
          const target = word.replace(/^[(“"']+|[.,;:!)”"']+$/gu, "");
          addPath(target, line, node.value.slice(0, index));
        }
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
