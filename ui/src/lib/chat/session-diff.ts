import type { DiffLine } from "./tool-call-diff.ts";

const MAX_SESSION_DIFF_FILE_LINES = 600;

export type ParsedFilePatch = ReturnType<typeof parseSessionDiffPatch>;

export function parseSessionDiffPatch(patch: string, formatGap: (count: number) => string) {
  const lines: DiffLine[] = [];
  let truncated = false;
  let inHunk = false;
  let oldNo = 1;
  let newNo = 1;
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.at(-1) === "") {
    rawLines.pop();
  }
  for (const raw of rawLines) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (!hunk && (!inHunk || raw.startsWith("\\"))) {
      continue;
    }
    if (lines.length >= MAX_SESSION_DIFF_FILE_LINES) {
      truncated = true;
      break;
    }
    if (hunk) {
      const oldStart = Number(hunk[1]) + (hunk[2] === "0" ? 1 : 0);
      const newStart = Number(hunk[3]) + (hunk[4] === "0" ? 1 : 0);
      const gap = oldStart - oldNo;
      if (gap > 0) {
        lines.push({
          kind: "skip",
          text: formatGap(gap),
          gap: { oldStart: oldNo, newStart: newNo, count: gap },
        });
      }
      oldNo = oldStart;
      newNo = newStart;
      inHunk = true;
      continue;
    }
    const kind = raw.startsWith("+") ? "add" : raw.startsWith("-") ? "del" : "ctx";
    lines.push({ kind, lineNo: kind === "del" ? oldNo : newNo, text: raw.slice(1) });
    if (kind !== "add") {
      oldNo += 1;
    }
    if (kind !== "del") {
      newNo += 1;
    }
  }
  return { lines, truncated };
}
