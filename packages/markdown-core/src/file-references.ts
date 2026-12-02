import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";
import { extractMarkdownBody } from "./frontmatter.js";

type MarkdownNode = ReturnType<typeof fromMarkdown>["children"][number];
type MarkdownFileReference = {
  kind: "link" | "path";
  line: number;
  target: string;
  owner?: string;
  checkout?: true;
};

// A complete, directory-qualified filename. Commands, globs and placeholders are examples.
const NAMED_PATH = /^(?:[\w.@-]+\/)+[\w.@-]+\.[\w-]+(?:#[\w.-]+)?$/u;
const EXPLICIT_PATH = /^(?:\{baseDir\}|\.\.?)\/(?:[\w.@-]+\/)*[\w.@-]+(?:#[\w.-]+)?$/u;
// Output destinations and working-directory defaults describe files the reader may create.
const OUTPUT_OR_DEFAULT_LINE =
  /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:(?:generate|write|save|create)\s+(?:the |an? )?(?:file|output)\s+(?:at|to|as)\b|(?:config(?:uration)?\s+)?default\s*:)/iu;
const OTHER_ROOT_QUALIFIER =
  /\b(?:that|another)\s+(?:directory|checkout|repository|skill)['’]s\s*$/iu;

export function findMarkdownFileReferences(source: string): MarkdownFileReference[] {
  const body = extractMarkdownBody(source);
  const bodyLines = body.split("\n");
  const lineOffset = source.split(/\r\n?|\n/u).length - bodyLines.length;
  const references: MarkdownFileReference[] = [];

  function addPath(target: string, line: number, precedingText: string, followingText = ""): void {
    if (
      (EXPLICIT_PATH.test(target) || NAMED_PATH.test(target)) &&
      !(
        target.startsWith("./") &&
        OUTPUT_OR_DEFAULT_LINE.test(bodyLines[line - lineOffset - 1] ?? "")
      ) &&
      (target.startsWith("{baseDir}/") || !OTHER_ROOT_QUALIFIER.test(precedingText))
    ) {
      const owner =
        precedingText.match(/(?:^|\s)\$?([\w-]+)(?:\s+skill)?['’]s\s*$/iu)?.[1] ??
        followingText.match(/^\s+(?:from|in|under)\s+(?:the\s+)?[`$]?([\w-]+)/iu)?.[1];
      const checkout =
        target.startsWith("./") &&
        /^\s*\((?:repo(?:sitory)?|project) (?:checkout|root)\)/iu.test(followingText);
      references.push({
        kind: "path",
        line,
        target,
        ...(owner ? { owner } : {}),
        ...(checkout ? { checkout: true } : {}),
      });
    }
  }

  function visit(node: MarkdownNode, linkLabel = false, precedingText = ""): string {
    const line = lineOffset + (node.position?.start.line ?? 1);
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      references.push({ kind: "link", line, target: node.url });
    } else if (!linkLabel && node.type === "inlineCode") {
      addPath(
        node.value,
        line,
        precedingText,
        body.slice(node.position?.end.offset).split("\n", 1)[0],
      );
      // A skill identifier in inline code can qualify the next resource path.
      return /^\$?[\w-]+$/u.test(node.value) ? precedingText + node.value : "";
    } else if (!linkLabel && node.type === "text") {
      // Count authored line breaks. Markdown entities can decode to additional newlines.
      const text = node.position
        ? body.slice(node.position.start.offset, node.position.end.offset)
        : node.value;
      let beforeLine = precedingText;
      for (const [offset, rawLine] of text.split("\n").entries()) {
        const decoded = decodeString(rawLine);
        for (const { 0: word, index } of decoded.matchAll(/\S+/gu)) {
          const target = word.replace(/^[(“"']+|[.,;:!)”"']+$/gu, "");
          addPath(
            target,
            line + offset,
            beforeLine + decoded.slice(0, index),
            decoded.slice(index + word.length),
          );
        }
        beforeLine += decoded + "\n";
      }
      return precedingText + node.value;
    }
    if ("children" in node) {
      // Link labels can contain images but need not name the destination file.
      const inLabel = linkLabel || node.type === "link" || node.type === "linkReference";
      const inlineFormatting = node.type === "emphasis" || node.type === "strong";
      let previousText = inlineFormatting ? precedingText : "";
      for (const child of node.children) {
        previousText = visit(child, inLabel, previousText);
      }
      if (inlineFormatting) {
        return previousText;
      }
    }
    return "";
  }

  for (const node of fromMarkdown(body).children) {
    visit(node);
  }
  return references;
}
