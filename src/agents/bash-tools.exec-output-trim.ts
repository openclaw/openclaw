import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatFullOutputFooter } from "./sessions/tools/tool-contracts.js";

/** Minimum raw output length before deterministic condensation/folding is considered. */
const EXEC_TRIM_THRESHOLD_CHARS = 4_000;
/** Minimum kept character budget when folding large noisy outputs (~30% window is 11.7K–40K). */
const EXEC_TRIM_MIN_KEEP_CHARS = 3_500;
/** Maximum kept character budget when folding large noisy outputs. */
const EXEC_TRIM_MAX_KEEP_CHARS = 12_000;
const EXEC_TRIM_TARGET_SHARE = 0.3;
const EXEC_TRIM_HEAD_SHARE = 0.4;
const EXEC_TRIM_MIN_SAVINGS_CHARS = 600;
const EXEC_TRIM_MIN_SAVINGS_RATIO = 0.15;
const EXEC_TRIM_MIN_HEAD_LINES = 6;
const EXEC_TRIM_MIN_TAIL_LINES = 8;
const EXEC_TRIM_ESTIMATED_MARKER_OVERHEAD = 200;

// Matches ANSI CSI sequences, OSC sequences, and standalone carriage returns.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_NOISE_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))|\\r`,
  "g",
);
const NUM_OR_HEX_RE = /(?:\b0x[0-9a-f]+\b|\b[0-9a-f]{7,}\b|[0-9]+(?:\.[0-9]+)?)/gi;
const ERROR_LINE_RE =
  /(?:^|\s)(?:error|err|fail(?:ed|ure)?|exception|traceback|panic|fatal|assert(?:ion)?|killed|sigkill|oom|exit code [1-9]|denied|timeout|not found|command not found)\b/i;

// Conservative explicit file-read command detector (skips folding when the user/agent
// intentionally asked to view a file directly without piping into another command).
const EXPLICIT_FILE_READ_RE =
  /^\s*(?:(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:(?:\/[^\s/]+)+\/)?(?:cat|head|tail|nl|bat|less|more|sed\s+-n|git\s+show)\b/i;
const SHELL_PIPE_OR_SUBSHELL_RE = /[|`]|&&\s*$|\$\(/;

export type ExecOutputTrimOptions = {
  command?: string;
  /** True when the in-memory ring buffer already dropped earlier output before `rawText`. */
  retentionCapDropped?: boolean;
};

export type ExecOutputTrimPlan = {
  /** Condensed/folded output containing `FOLD_PLACEHOLDER` when a middle span was folded. */
  readonly templateText: string;
  /** True when condensation (ANSI/blank/template dedup) removed or altered content. */
  readonly condensed: boolean;
  /** True when a middle span was folded out (either line-bounded or character-sliced). */
  readonly middleFolded: boolean;
  /** 1-based inclusive raw line range omitted by Head+Tail folding when exact bounds are known. */
  readonly foldedRange?: { readonly startLine: number; readonly endLine: number };
  readonly retentionCapDropped: boolean;
  readonly rawChars: number;
};

const FOLD_PLACEHOLDER = "\u0000__EXEC_FOLD__\u0000";

function isExplicitFileReadCommand(command?: string): boolean {
  if (!command) {
    return false;
  }
  const trimmed = command.trim().replace(/;+\s*$/, "");
  if (!trimmed || SHELL_PIPE_OR_SUBSHELL_RE.test(trimmed)) {
    return false;
  }
  // Check the final segment of simple sequential chains like `cd src && cat index.ts`.
  const segments = trimmed.split(/\s*(?:&&|;)\s*/).filter(Boolean);
  const lastSegment = segments.at(-1);
  if (!lastSegment) {
    return false;
  }
  return EXPLICIT_FILE_READ_RE.test(lastSegment);
}

function looksStructuredOutput(text: string): boolean {
  const lead = text.trimStart();
  return (
    lead.startsWith("{") ||
    lead.startsWith("[") ||
    lead.startsWith("diff --git ") ||
    lead.startsWith("--- ") ||
    lead.startsWith("+++ ")
  );
}

function lineSkeleton(line: string): string {
  return line.trim().replace(NUM_OR_HEX_RE, "#").slice(0, 80);
}

type IndexedLine = {
  readonly text: string;
  /** 1-based inclusive raw line span covered by this entry. */
  readonly rawStartLine: number;
  readonly rawEndLine: number;
};

type CondensedLines = {
  readonly lines: IndexedLine[];
  readonly condensed: boolean;
};

function condensePlainLogLines(
  rawLines: readonly string[],
  retentionCapDropped: boolean,
): CondensedLines {
  const lines: IndexedLine[] = [];
  let condensed = false;

  let i = 0;
  const n = rawLines.length;
  while (i < n) {
    const rawLine = rawLines[i]!;
    const cleaned = rawLine.replace(ANSI_NOISE_RE, "").trimEnd();
    if (cleaned !== rawLine) {
      condensed = true;
    }

    if (!cleaned.trim()) {
      const prev = lines.at(-1);
      if (prev && prev.text === "") {
        lines[lines.length - 1] = {
          text: "",
          rawStartLine: prev.rawStartLine,
          rawEndLine: i + 1,
        };
        condensed = true;
        i += 1;
        continue;
      }
      lines.push({ text: "", rawStartLine: i + 1, rawEndLine: i + 1 });
      i += 1;
      continue;
    }

    if (!ERROR_LINE_RE.test(cleaned)) {
      const sk = lineSkeleton(cleaned);
      if (sk.length > 0) {
        let j = i + 1;
        while (j < n) {
          const nextClean = rawLines[j]!.replace(ANSI_NOISE_RE, "").trimEnd();
          if (
            !nextClean.trim() ||
            ERROR_LINE_RE.test(nextClean) ||
            lineSkeleton(nextClean) !== sk
          ) {
            break;
          }
          j += 1;
        }
        if (j - i >= 4) {
          const lastClean = rawLines[j - 1]!.replace(ANSI_NOISE_RE, "").trimEnd();
          const omittedCount = j - i - 2;
          const lineRef = retentionCapDropped ? "" : `; raw lines ${i + 2}-${j - 1}`;
          lines.push({ text: cleaned, rawStartLine: i + 1, rawEndLine: i + 1 });
          lines.push({
            text: `  … [${omittedCount} similar lines omitted${lineRef}]`,
            rawStartLine: i + 2,
            rawEndLine: j - 1,
          });
          lines.push({ text: lastClean, rawStartLine: j, rawEndLine: j });
          condensed = true;
          i = j;
          continue;
        }
      }
    }

    lines.push({ text: cleaned, rawStartLine: i + 1, rawEndLine: i + 1 });
    i += 1;
  }

  return { lines, condensed };
}

function foldHeadTail(
  lines: readonly IndexedLine[],
  targetChars: number,
): {
  templateText: string;
  middleFolded: boolean;
  foldedRange?: { startLine: number; endLine: number };
} {
  const joined = lines.map((entry) => entry.text).join("\n");
  if (joined.length <= targetChars) {
    return { templateText: joined, middleFolded: false };
  }

  const headBudget = Math.floor(targetChars * EXEC_TRIM_HEAD_SHARE);
  const tailBudget = targetChars - headBudget;

  // Single-line or ultra-long-line fallback: slice UTF-16 safely without guessing line bounds.
  if (lines.length < EXEC_TRIM_MIN_HEAD_LINES + EXEC_TRIM_MIN_TAIL_LINES + 2) {
    const head = sliceUtf16Safe(joined, 0, headBudget);
    const tail = sliceUtf16Safe(joined, Math.max(head.length, joined.length - tailBudget));
    if (head.length + tail.length >= joined.length) {
      return { templateText: joined, middleFolded: false };
    }
    return {
      templateText: `${head}\n${FOLD_PLACEHOLDER}\n${tail}`,
      middleFolded: true,
    };
  }

  let headEnd = 0;
  let headChars = 0;
  while (headEnd < lines.length) {
    const add = lines[headEnd]!.text.length + 1;
    if (headEnd >= EXEC_TRIM_MIN_HEAD_LINES && headChars + add > headBudget) {
      break;
    }
    if (headChars + add > targetChars - EXEC_TRIM_MIN_TAIL_LINES * 20 && headEnd > 0) {
      break;
    }
    headChars += add;
    headEnd += 1;
  }

  let tailStart = lines.length;
  let tailChars = 0;
  while (tailStart > headEnd) {
    const add = lines[tailStart - 1]!.text.length + 1;
    const tailCount = lines.length - tailStart;
    if (tailCount >= EXEC_TRIM_MIN_TAIL_LINES && tailChars + add > tailBudget) {
      break;
    }
    if (headChars + tailChars + add > targetChars && tailCount > 0) {
      break;
    }
    tailChars += add;
    tailStart -= 1;
  }

  if (tailStart <= headEnd + 1) {
    return { templateText: joined, middleFolded: false };
  }

  const startLine = lines[headEnd]!.rawStartLine;
  const endLine = lines[tailStart - 1]!.rawEndLine;
  const headText = lines
    .slice(0, headEnd)
    .map((entry) => entry.text)
    .join("\n");
  const tailText = lines
    .slice(tailStart)
    .map((entry) => entry.text)
    .join("\n");
  return {
    templateText: `${headText}\n${FOLD_PLACEHOLDER}\n${tailText}`,
    middleFolded: true,
    foldedRange: { startLine, endLine },
  };
}

/**
 * Plan deterministic 0 ms condensation + Head/Tail folding for a foreground exec output.
 * Returns `undefined` when the output is small, an explicit file read, structured JSON/diff,
 * or savings are below the minimum-benefit gate.
 */
export function planExecOutputTrim(
  rawText: string,
  options?: ExecOutputTrimOptions,
): ExecOutputTrimPlan | undefined {
  if (rawText.length <= EXEC_TRIM_THRESHOLD_CHARS) {
    return undefined;
  }
  if (isExplicitFileReadCommand(options?.command) || looksStructuredOutput(rawText)) {
    return undefined;
  }

  const retentionCapDropped = options?.retentionCapDropped === true;
  const rawLines = rawText.split("\n");
  const indexed = condensePlainLogLines(rawLines, retentionCapDropped);

  const targetChars = Math.min(
    EXEC_TRIM_MAX_KEEP_CHARS,
    Math.max(EXEC_TRIM_MIN_KEEP_CHARS, Math.floor(rawText.length * EXEC_TRIM_TARGET_SHARE)),
  );
  const folded = foldHeadTail(indexed.lines, targetChars);
  if (!indexed.condensed && !folded.middleFolded) {
    return undefined;
  }

  const estimatedLength = folded.templateText.length + EXEC_TRIM_ESTIMATED_MARKER_OVERHEAD;
  const savings = rawText.length - estimatedLength;
  if (
    savings < EXEC_TRIM_MIN_SAVINGS_CHARS ||
    savings / rawText.length < EXEC_TRIM_MIN_SAVINGS_RATIO
  ) {
    return undefined;
  }

  return {
    templateText: folded.templateText,
    condensed: indexed.condensed,
    middleFolded: folded.middleFolded,
    foldedRange: folded.foldedRange,
    retentionCapDropped,
    rawChars: rawText.length,
  };
}

/**
 * Render a planned exec output trim with an authoritative spill-file recovery pointer.
 * Callers must only invoke this when a complete spill file exists on disk.
 */
export function renderExecOutputTrim(plan: ExecOutputTrimPlan, spill: { path: string }): string {
  const footer = formatFullOutputFooter(spill.path);
  if (plan.middleFolded) {
    if (plan.retentionCapDropped || !plan.foldedRange) {
      const marker = `… [middle output folded — ${footer}; inspect it if needed, do not rerun]`;
      return plan.templateText.replace(FOLD_PLACEHOLDER, () => marker);
    }
    const { startLine, endLine } = plan.foldedRange;
    const marker = `… [lines ${startLine}-${endLine} folded — ${footer}; read lines ${startLine}-${endLine} if needed, do not rerun]`;
    return plan.templateText.replace(FOLD_PLACEHOLDER, () => marker);
  }
  return `${plan.templateText}\n\n[Condensed repetitive output. ${footer}]`;
}
