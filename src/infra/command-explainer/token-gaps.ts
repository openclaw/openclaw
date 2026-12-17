import type { Node as TreeSitterNode } from "web-tree-sitter";
import { shellWordValue } from "./shell-text.js";

type EscapedBlank = { startIndex: number; endIndex: number };

export type RecoveredWord = {
  startIndex: number;
  endIndex: number;
  value: string;
  parts: (TreeSitterNode | EscapedBlank)[];
};

export function recoverLiteralWords(
  source: string,
  nameEnd: number,
  command: TreeSitterNode,
  argumentTypes: ReadonlySet<string>,
): RecoveredWord[] | null {
  if (source[nameEnd] !== " " && source[nameEnd] !== "\t") {
    return null;
  }
  const words: RecoveredWord[] = [];
  function append(part: TreeSitterNode | EscapedBlank, value: string) {
    const previous = words.at(-1);
    const parts = "type" in part && part.type === "concatenation" ? part.namedChildren : [part];
    if (previous && previous.endIndex === part.startIndex) {
      previous.endIndex = part.endIndex;
      previous.value += value;
      previous.parts.push(...parts);
    } else {
      words.push({ startIndex: part.startIndex, endIndex: part.endIndex, value, parts });
    }
  }
  let cursor = nameEnd;
  for (const node of command.childrenForFieldName("argument")) {
    if (!argumentTypes.has(node.type)) {
      return null;
    }
    const word = shellWordValue(node);
    if (word.kind !== "literal") {
      return null;
    }
    while (cursor < node.startIndex) {
      const char = source[cursor];
      if (char === " " || char === "\t") {
        cursor += 1;
        continue;
      }
      const next = source[cursor + 1];
      if (char !== "\\" || (next !== " " && next !== "\t") || cursor + 2 > node.startIndex) {
        return null;
      }
      append({ startIndex: cursor, endIndex: cursor + 2 }, next);
      cursor += 2;
    }
    append(node, word.value);
    cursor = node.endIndex;
  }
  return cursor === command.endIndex ? words : null;
}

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
