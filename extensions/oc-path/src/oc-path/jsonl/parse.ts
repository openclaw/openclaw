import { parseJsonc } from "../jsonc/parse.js";
import { sourceLineEnding } from "../source.js";
import type { JsonlAst, JsonlLine } from "./ast.js";

export function parseJsonl(raw: string): JsonlAst {
  const lineEnding = sourceLineEnding(raw);

  let body = raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  body = body.replace(/\r\n/g, "\n");
  const lines: JsonlLine[] = [];

  if (raw.length === 0) {
    return { kind: "jsonl", raw, lines, lineEnding };
  }

  const parts = body.split("\n");
  parts.forEach((lineText, idx) => {
    const lineNo = idx + 1;
    if (lineText.trim().length === 0) {
      lines.push({ kind: "blank", line: lineNo, raw: lineText });
      return;
    }
    const r = parseJsonc(lineText, { requireCompleteValue: true });
    if (r.root === null) {
      lines.push({ kind: "malformed", line: lineNo, raw: lineText });
      return;
    }
    lines.push({
      kind: "value",
      line: lineNo,
      value: r.root,
      raw: lineText,
    });
  });

  return { kind: "jsonl", raw, lines, lineEnding };
}
