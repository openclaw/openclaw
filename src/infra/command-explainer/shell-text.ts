import type { Node as TreeSitterNode } from "web-tree-sitter";
import type { CommandStep } from "./types.js";

export function hasEscapedLineContinuation(text: string): boolean {
  return /\\(?:\r\n|[\r\n])/.test(text);
}

function hasUnquotedShellExpansionSource(value: string): boolean {
  let quote: "single" | "double" | "ansi" | null = null;
  let escaped = false;
  let atWordStart = true;
  let previousUnescapedDollar = false;
  for (const char of value) {
    if (escaped) {
      escaped = false;
      previousUnescapedDollar = false;
      continue;
    }
    if (quote !== "single" && char === "\\") {
      escaped = true;
      previousUnescapedDollar = false;
      continue;
    }
    if (quote === "single" || quote === "ansi") {
      if (char === "'") {
        quote = null;
      }
      continue;
    }
    if (quote === "double") {
      if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (char === "'") {
      quote = previousUnescapedDollar ? "ansi" : "single";
      previousUnescapedDollar = false;
      continue;
    }
    previousUnescapedDollar = char === "$" && !previousUnescapedDollar;
    if (char === '"') {
      quote = "double";
      continue;
    }
    if (/\s/u.test(char)) {
      atWordStart = true;
      continue;
    }
    if (char === "~" && atWordStart) {
      return true;
    }
    if (char === "{" || char === "*" || char === "?" || char === "[") {
      return true;
    }
    atWordStart = false;
  }
  return false;
}

export function hasArgumentShellExpansionSource(step: CommandStep): boolean {
  const executableEnd = Math.max(0, step.executableSpan.endIndex - step.span.startIndex);
  return hasUnquotedShellExpansionSource(step.text.slice(executableEnd));
}

function hasUnescapedDynamicPattern(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (ch === "*" || ch === "?") {
      return true;
    }
    if (ch === "[" && text.indexOf("]", index + 1) > index + 1) {
      return true;
    }
    if (ch === "{" && text.indexOf("}", index + 1) > index + 1) {
      return true;
    }
  }
  return false;
}

const ANSI_C_SIMPLE_ESCAPES: Record<string, string> = {
  "'": "'",
  '"': '"',
  "?": "?",
  "\\": "\\",
  a: "\u0007",
  b: "\b",
  e: "\u001B",
  E: "\u001B",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

export function decodeShellText(
  text: string,
  quoting: "unquoted" | "double" | "ansi-c" = "unquoted",
  sourceOffsets?: number[],
): string {
  return readShellText(text, quoting, sourceOffsets).decoded;
}

function readShellText(
  text: string,
  quoting: "unquoted" | "double" | "ansi-c",
  sourceOffsets?: number[],
) {
  const prefix = quoting === "double" ? '"' : quoting === "ansi-c" ? "$'" : "";
  const hasQuotes =
    prefix &&
    text.length > prefix.length &&
    text.startsWith(prefix) &&
    text.endsWith(prefix.slice(-1));
  let lossy = quoting === "ansi-c" && !hasQuotes;
  const bodyStart = hasQuotes ? prefix.length : 0;
  const body = hasQuotes ? text.slice(bodyStart, -1) : text;
  let decoded = "";
  if (sourceOffsets) {
    sourceOffsets.push(bodyStart);
  }
  const append = (value: string, sourceEndOffset: number) => {
    decoded += value;
    if (sourceOffsets) {
      for (let remaining = value.length; remaining > 0; remaining -= 1) {
        sourceOffsets.push(sourceEndOffset);
      }
    }
  };
  for (let index = 0; index < body.length; index += 1) {
    const ch = body.charAt(index);
    const next = body[index + 1];
    const sourceOffset = bodyStart + index;
    if (quoting === "ansi-c" && (ch === "'" || (ch === "\\" && next === undefined))) {
      lossy = true;
    }
    if (
      ch !== "\\" ||
      next === undefined ||
      (quoting === "double" && !["\\", '"', "$", "`", "\n", "\r"].includes(next))
    ) {
      append(ch, sourceOffset + 1);
      continue;
    }
    if (quoting !== "ansi-c" && (next === "\n" || next === "\r")) {
      const width = next === "\r" && body[index + 2] === "\n" ? 3 : 2;
      if (sourceOffsets) {
        sourceOffsets[decoded.length] = sourceOffset + width;
      }
      index += width - 1;
      continue;
    }

    let digits: string | undefined;
    let radix = 16;
    let prefixLength = 2;
    if (quoting === "ansi-c") {
      if (next === "x" || next === "u" || next === "U") {
        const maxLength = next === "x" ? 2 : next === "u" ? 4 : 8;
        digits = body.slice(index + 2).match(new RegExp(`^[0-9A-Fa-f]{1,${maxLength}}`))?.[0];
      } else if (/^[0-7]$/.test(next)) {
        digits = body.slice(index + 1).match(/^[0-7]{1,3}/)?.[0];
        radix = 8;
        prefixLength = 1;
      }
    }
    if (digits) {
      const endOffset = sourceOffset + prefixLength + digits.length;
      const codePoint = Number.parseInt(digits, radix);
      lossy ||= codePoint === 0 || codePoint > 0x7f || next === "u" || next === "U";
      try {
        append(String.fromCodePoint(codePoint), endOffset);
      } catch {
        append(`\\${next}${digits}`, endOffset);
      }
      index += prefixLength + digits.length - 1;
      continue;
    }

    const value = quoting === "ansi-c" ? ANSI_C_SIMPLE_ESCAPES[next] : next;
    lossy ||= value === undefined;
    append(value ?? next, sourceOffset + 2);
    index += 1;
  }
  return { decoded, lossy };
}

type ShellWordValue = { kind: "literal" | "dynamic"; value: string; uncertain?: boolean };

const DYNAMIC_WORD_NODE_TYPES = new Set([
  "arithmetic_expansion",
  "command_substitution",
  "expansion",
  "process_substitution",
  "simple_expansion",
]);

function hasDynamicWordPart(root: TreeSitterNode): boolean {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (DYNAMIC_WORD_NODE_TYPES.has(node.type)) {
      return true;
    }
    for (const child of node.namedChildren) {
      pending.push(child);
    }
  }
  return false;
}

export function shellWordValue(node: TreeSitterNode, shell?: string): ShellWordValue {
  if (DYNAMIC_WORD_NODE_TYPES.has(node.type)) {
    return { kind: "dynamic", value: node.text };
  }
  if (
    node.type !== "command_name" &&
    node.type !== "concatenation" &&
    node.namedChildren.some((child) => hasDynamicWordPart(child))
  ) {
    return {
      kind: "dynamic",
      value: node.type === "string" ? decodeShellText(node.text, "double") : node.text,
    };
  }

  switch (node.type) {
    case "command_name":
    case "concatenation": {
      const parts = node.children;
      if (parts.length === 0) {
        return {
          kind: hasUnescapedDynamicPattern(node.text) ? "dynamic" : "literal",
          value: decodeShellText(node.text),
        };
      }
      let value = "";
      let dynamic = node.type === "concatenation" && hasUnquotedShellExpansionSource(node.text);
      let uncertain = false;
      for (const part of parts) {
        const partValue = shellWordValue(part, shell);
        uncertain ||= partValue.uncertain === true;
        value += partValue.value;
        dynamic ||= partValue.kind === "dynamic";
      }
      return { kind: dynamic ? "dynamic" : "literal", value, uncertain };
    }
    case "word":
      return {
        kind: hasUnescapedDynamicPattern(node.text) ? "dynamic" : "literal",
        value: decodeShellText(node.text),
      };
    case "raw_string":
      return { kind: "literal", value: node.text.slice(1, -1) };
    case "string":
      return { kind: "literal", value: decodeShellText(node.text, "double") };
    case "ansi_c_string": {
      const { decoded, lossy } = readShellText(node.text, "ansi-c");
      return {
        kind: "literal",
        value: decoded,
        uncertain: shell !== undefined && (lossy || (shell !== "bash" && shell !== "zsh")),
      };
    }
    default:
      return {
        kind: node.namedChildren.some((child) => shellWordValue(child).kind === "dynamic")
          ? "dynamic"
          : "literal",
        value: decodeShellText(node.text),
      };
  }
}
