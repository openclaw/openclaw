import type { Node as TreeSitterNode } from "web-tree-sitter";

function unparsedText(source: string, start: number, end: number) {
  for (let index = start; index < end; index += 1) {
    const char = source[index];
    if (char === " " || char === "\t" || char === "\n") {
      continue;
    }
    const escaped = char === "\\" && index + 1 < end ? source[index + 1] : undefined;
    if (escaped === "\n") {
      index += 1;
      continue;
    }
    const width = escaped === " " || escaped === "\t" ? 2 : 1;
    return { startIndex: index, endIndex: index + width };
  }
  return undefined;
}

export function findUnparsedSource(source: string, node: TreeSitterNode) {
  const { type, children } = node;
  const program = type === "program";
  if ((!program && children.length === 0) || type === "string" || type === "heredoc_body") {
    return undefined;
  }
  let cursor = program ? 0 : node.startIndex;
  for (const child of children) {
    const gap = unparsedText(source, cursor, child.startIndex);
    if (gap) {
      return gap;
    }
    cursor = child.endIndex;
  }
  return unparsedText(source, cursor, program ? source.length : node.endIndex);
}
