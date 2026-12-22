import type { Node as TreeSitterNode } from "web-tree-sitter";

const COMMAND_TOKEN_SEPARATOR = /^(?:[ \t]|\\\r?\n)*$/;
const TOKEN_SEPARATOR = /^(?:[ \t\n]|\r\n|\\\r?\n)*$/;

export function hasAmbiguousTokenSeparator(node: TreeSitterNode, source: string): boolean {
  // Gaps inside double quotes are argument data. Nested substitutions are visited separately.
  if (node.type === "string") {
    return false;
  }
  if (node.childCount === 0 || node.type === "heredoc_body") {
    return false;
  }
  const separator = node.type === "command" ? COMMAND_TOKEN_SEPARATOR : TOKEN_SEPARATOR;
  let gapStart = node.type === "program" ? 0 : node.startIndex;
  for (const child of node.children) {
    if (!separator.test(source.slice(gapStart, child.startIndex))) {
      return true;
    }
    gapStart = child.endIndex;
  }
  return !separator.test(
    source.slice(gapStart, node.type === "program" ? source.length : node.endIndex),
  );
}
