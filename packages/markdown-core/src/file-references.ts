import { fromMarkdown } from "mdast-util-from-markdown";
import { extractMarkdownBody } from "./frontmatter.js";

type MarkdownNode = ReturnType<typeof fromMarkdown>["children"][number];
type MarkdownFileReference = {
  kind: "link" | "image" | "path";
  line: number;
  target: string;
  owner?: string;
  checkout?: true;
};

// A complete, directory-qualified filename. Commands, globs and placeholders are examples.
const NAMED_PATH = /^(?:[\w.@-]+\/)+[\w.@-]+\.[\w-]+(?:#[\w.-]+)?$/u;
const EXPLICIT_PATH = /^(?:\{baseDir\}|\.\.?)\/(?:[\w.@-]+\/)*[\w.@-]+(?:#[\w.-]+)?$/u;
// Only the destination of an output/default declaration and its listed alternatives may be absent.
const OUTPUT_OR_DEFAULT_PREFIX =
  /\b(?:(?:generate|write|save|create)\s+(?:the |an? )?(?:file|output)\s+(?:at|to|as)(?:\s+the requested path,?\s+or)?|(?:config(?:uration)?\s+)?default\s*:)\s*(?:\.\/[\w.@/-]+(?:\s+\/\s+|,?\s+or\s+))*$/iu;
const OTHER_ROOT_QUALIFIER =
  /\b(?:that|another)\s+(?:directory|checkout|repository|skill)['’]s\s*$/iu;

export function findMarkdownFileReferences(source: string): MarkdownFileReference[] {
  const body = extractMarkdownBody(source);
  const lineOffset = source.split(/\r\n?|\n/u).length - body.split("\n").length;
  // The parser decodes escapes and entities before exposing text. Record where each
  // authored newline falls in that text so an encoded newline cannot shift diagnostics.
  const textLineEnds = new Map<number, number>();
  const tree = fromMarkdown(body, {
    mdastExtensions: [
      {
        enter: {
          lineEnding(token) {
            const parent = this.stack.at(-1);
            const tail = parent && "children" in parent ? parent.children.at(-1) : undefined;
            if (tail?.type === "text") {
              textLineEnds.set(token.start.line, tail.value.length);
            }
          },
        },
      },
    ],
  });
  const references: MarkdownFileReference[] = [];
  const imageLabels = new Set<string>();
  const definitions = new Map<MarkdownFileReference, string>();

  function addPath(target: string, line: number, precedingText: string, followingText = ""): void {
    if (
      (EXPLICIT_PATH.test(target) || NAMED_PATH.test(target)) &&
      !(target.startsWith("./") && OUTPUT_OR_DEFAULT_PREFIX.test(precedingText)) &&
      (target.startsWith("{baseDir}/") || !OTHER_ROOT_QUALIFIER.test(precedingText))
    ) {
      const owner = precedingText.match(/(?:^|\s)\$?([\w-]+)(?:\s+skill)?['’]s\s*$/iu)?.[1];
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
      const ref: MarkdownFileReference = {
        kind: node.type === "image" ? "image" : "link",
        line,
        target: node.url,
      };
      references.push(ref);
      if (node.type === "definition") {
        definitions.set(ref, node.identifier);
      }
    } else if (node.type === "imageReference") {
      imageLabels.add(node.identifier);
    } else if (!linkLabel && node.type === "inlineCode") {
      addPath(
        node.value,
        line,
        precedingText,
        body.slice(node.position?.end.offset).split("\n", 1)[0],
      );
      // Preserve names that can qualify a helper and paths that can introduce another output.
      return /^\$?[\w-]+$/u.test(node.value) ||
        (node.value.startsWith("./") && EXPLICIT_PATH.test(node.value))
        ? precedingText + node.value
        : "";
    } else if (!linkLabel && node.type === "text") {
      let sourceLine = node.position?.start.line ?? 1;
      const endLine = node.position?.end.line ?? sourceLine;
      for (const { 0: word, index } of node.value.matchAll(/\S+/gu)) {
        while (sourceLine < endLine && index >= (textLineEnds.get(sourceLine) ?? 0)) {
          sourceLine++;
        }
        addPath(
          word.replace(/^[(“"']+|[.,;:!)”"']+$/gu, ""),
          lineOffset + sourceLine,
          precedingText + node.value.slice(0, index),
          node.value.slice(
            index + word.length,
            sourceLine < endLine ? textLineEnds.get(sourceLine) : undefined,
          ),
        );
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

  for (const node of tree.children) {
    visit(node);
  }
  for (const [ref, label] of definitions) {
    if (imageLabels.has(label)) {
      ref.kind = "image";
    }
  }
  return references;
}
