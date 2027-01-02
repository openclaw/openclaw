import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import { getCandidateHint } from "./sessions/tools/edit-diff.js";
import { ToolInputError } from "./tool-input-error.js";

const DASH_PUNCTUATION = /[\u2010-\u2015\u2212]/g;
const SINGLE_QUOTE_PUNCTUATION = /[\u2018-\u201B]/g;
const DOUBLE_QUOTE_PUNCTUATION = /[\u201C-\u201F]/g;
const SPACE_PUNCTUATION = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export type UpdateFileChunk = {
  changeContext?: string;
  oldLines: string[];
  newLines: string[];
  contextOldIndexes: Array<number | undefined>;
  isEndOfFile: boolean;
};

const PATCH_ERROR_QUOTE_LIMIT = 800;

function quotePatchLines(lines: string[]): string {
  const text = lines.join("\n");
  return text.length <= PATCH_ERROR_QUOTE_LIMIT
    ? text
    : `${truncateUtf16Safe(text, PATCH_ERROR_QUOTE_LIMIT)}\n... (truncated)`;
}

type LineEnding = "\r\n" | "\r" | "\n" | "";

type SourceLine = {
  text: string;
  ending: LineEnding;
};

type SourceFile = {
  bom: string;
  lines: SourceLine[];
  preferredEnding: Exclude<LineEnding, "">;
  missingFinalEnding: boolean;
};

type Replacement = [number, number, SourceLine[]];

export async function applyUpdateHunk(
  filePath: string,
  chunks: UpdateFileChunk[],
  options: { readFile: (filePath: string) => Promise<string>; staged?: boolean },
): Promise<string> {
  const originalContents = await options.readFile(filePath).catch((err: unknown) => {
    throw new Error(`Failed to read file to update ${filePath}: ${formatErrorMessage(err)}`);
  });

  const source = parseSourceFile(originalContents);
  const replacements = computeReplacements(
    source,
    filePath,
    chunks,
    options.staged ? "staged" : "file",
  );
  const newLines = applyReplacements(source.lines, replacements);
  ensureInteriorEndings(newLines, source.preferredEnding);
  return source.bom + newLines.map((line) => line.text + line.ending).join("");
}

function computeReplacements(
  source: SourceFile,
  filePath: string,
  chunks: UpdateFileChunk[],
  sourceKind: "file" | "staged",
): Replacement[] {
  const originalLines = source.lines.map((line) => line.text);
  const replacements: Replacement[] = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const contextSearch = seekSequence(originalLines, [chunk.changeContext], lineIndex, false);
      if (contextSearch.kind === "ambiguous") {
        throw new ToolInputError(
          `Found ${contextSearch.occurrences} occurrences of context '${chunk.changeContext}' in ${filePath} ${describeLines(contextSearch)}. The context must be unique; use a more specific @@ context line.`,
        );
      }
      if (contextSearch.kind === "missing") {
        throw new ToolInputError(`Failed to find context '${chunk.changeContext}' in ${filePath}`);
      }
      lineIndex = contextSearch.index + 1;
    }

    if (chunk.oldLines.length === 0) {
      const insertionIndex =
        chunk.changeContext && !chunk.isEndOfFile ? lineIndex : source.lines.length;
      const insertedLines = buildChangedLines({
        sourceLines: source.lines,
        startIndex: insertionIndex,
        oldCount: 0,
        newLines: chunk.newLines,
        preferredEnding: source.preferredEnding,
      });
      const finalInsertedLine = insertedLines.at(-1);
      if (
        source.missingFinalEnding &&
        insertionIndex === source.lines.length &&
        finalInsertedLine
      ) {
        finalInsertedLine.ending = "";
      }
      replacements.push([insertionIndex, 0, insertedLines]);
      lineIndex = insertionIndex;
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let search = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);

    if (
      search.kind === "missing" &&
      !source.missingFinalEnding &&
      pattern.length > 1 &&
      pattern.at(-1) === "" &&
      newSlice.length > 0 &&
      newSlice.at(-1) === "" &&
      chunk.contextOldIndexes[newSlice.length - 1] === pattern.length - 1
    ) {
      const trimmedPattern = pattern.slice(0, -1);
      const eofSearch = seekSequence(originalLines, trimmedPattern, lineIndex, true);
      if (eofSearch.kind === "found") {
        pattern = trimmedPattern;
        newSlice = newSlice.slice(0, -1);
        search = eofSearch;
      }
    }

    if (search.kind === "ambiguous") {
      throw new ToolInputError(
        `Found ${search.occurrences} occurrences of these lines in ${filePath} ${describeLines(search)}. The lines must be unique; include more surrounding lines in the hunk or add an @@ context line:\n${quotePatchLines(chunk.oldLines)}`,
      );
    }
    if (search.kind === "missing") {
      const applied =
        sourceKind === "file" &&
        chunk.contextOldIndexes.slice(0, newSlice.length).includes(undefined)
          ? seekSequence(originalLines, newSlice, lineIndex, chunk.isEndOfFile, true)
          : undefined;
      const hintStart = chunk.isEndOfFile
        ? Math.max(lineIndex, originalLines.length - pattern.length, 0)
        : lineIndex;
      const hint =
        applied?.kind === "found"
          ? `\nThe hunk's new lines already appear at line ${applied.index + 1}; this hunk may already be applied.`
          : getCandidateHint(
              originalLines.slice(hintStart).join("\n"),
              chunk.oldLines.join("\n"),
              hintStart + 1,
              sourceKind,
            );
      throw new ToolInputError(
        `Failed to find expected lines in ${filePath}:\n${quotePatchLines(chunk.oldLines)}${hint}`,
      );
    }
    const found = search.index;

    const oldCount = pattern.length;
    const contextOldIndexes = chunk.contextOldIndexes;
    const replacementLines: SourceLine[] = [];
    let oldStart = 0;
    let newStart = 0;

    for (const [newContext, oldContext] of contextOldIndexes.entries()) {
      if (
        oldContext === undefined ||
        oldContext >= pattern.length ||
        newContext >= newSlice.length
      ) {
        continue;
      }
      appendLines(
        replacementLines,
        buildChangedLines({
          sourceLines: source.lines,
          startIndex: found + oldStart,
          oldCount: oldContext - oldStart,
          newLines: newSlice.slice(newStart, newContext),
          preferredEnding: source.preferredEnding,
        }),
      );
      replacementLines.push(source.lines[found + oldContext]!);
      oldStart = oldContext + 1;
      newStart = newContext + 1;
    }

    appendLines(
      replacementLines,
      buildChangedLines({
        sourceLines: source.lines,
        startIndex: found + oldStart,
        oldCount: pattern.length - oldStart,
        newLines: newSlice.slice(newStart),
        preferredEnding: source.preferredEnding,
      }),
    );
    replacements.push([found, oldCount, replacementLines]);
    lineIndex = found + pattern.length;
  }

  replacements.sort((a, b) => a[0] - b[0]);
  return replacements;
}

function appendLines(target: SourceLine[], items: SourceLine[]) {
  for (const item of items) {
    target.push(item);
  }
}

function buildChangedLines(params: {
  sourceLines: SourceLine[];
  startIndex: number;
  oldCount: number;
  newLines: string[];
  preferredEnding: Exclude<LineEnding, "">;
}): SourceLine[] {
  const { sourceLines, startIndex, oldCount, newLines, preferredEnding } = params;
  const replacedLines = sourceLines.slice(startIndex, startIndex + oldCount);
  const nearbyEnding =
    replacedLines.find((line) => line.ending)?.ending ||
    sourceLines.at(startIndex)?.ending ||
    sourceLines.at(startIndex - 1)?.ending ||
    preferredEnding;
  return newLines.map((text, index) => {
    let ending: LineEnding = nearbyEnding;
    if (replacedLines.length === newLines.length) {
      ending = replacedLines.at(index)?.ending ?? nearbyEnding;
    } else if (index === newLines.length - 1 && replacedLines.length > 0) {
      ending = replacedLines.at(-1)?.ending ?? nearbyEnding;
    } else if (index < replacedLines.length - 1) {
      ending = replacedLines.at(index)?.ending ?? nearbyEnding;
    }
    return { text, ending };
  });
}

function applyReplacements(lines: SourceLine[], replacements: Replacement[]): SourceLine[] {
  let result = lines;
  for (const [startIndex, oldLen, newLines] of replacements.toReversed()) {
    result = result.slice(0, startIndex).concat(newLines, result.slice(startIndex + oldLen));
  }
  return result;
}

function parseSourceFile(contents: string): SourceFile {
  const bom = contents.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = bom ? contents.slice(1) : contents;
  const rawLines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g) ?? [];
  const lines = rawLines.map(splitLineEnding);
  const preferredEnding = lines.find((line) => line.ending)?.ending || "\n";
  return {
    bom,
    lines,
    preferredEnding,
    missingFinalEnding: lines.length > 0 && lines.at(-1)?.ending === "",
  };
}

function splitLineEnding(line: string): SourceLine {
  for (const ending of ["\r\n", "\r", "\n"] as const) {
    if (line.endsWith(ending)) {
      return { text: line.slice(0, -ending.length), ending };
    }
  }
  return { text: line, ending: "" };
}

function ensureInteriorEndings(
  lines: SourceLine[],
  preferredEnding: Exclude<LineEnding, "">,
): void {
  for (const line of lines.slice(0, -1)) {
    line.ending ||= preferredEnding;
  }
}

type SequenceSearch =
  | { kind: "found"; index: number }
  | { kind: "ambiguous"; occurrences: number; sample: number[] }
  | { kind: "missing" };

const AMBIGUOUS_SAMPLE_LIMIT = 10;

function describeLines(search: { occurrences: number; sample: number[] }): string {
  const shown = search.sample.map((index) => index + 1).join(", ");
  return `at lines ${shown}${search.occurrences > search.sample.length ? ", ..." : ""}`;
}

function seekSequence(
  lines: string[],
  pattern: string[],
  start: number,
  eof: boolean,
  exact = false,
): SequenceSearch {
  if (pattern.length === 0 || pattern.length > lines.length) {
    return { kind: "missing" };
  }

  const maxStart = lines.length - pattern.length;
  const searchStart = eof ? Math.max(start, maxStart) : start;
  if (searchStart > maxStart) {
    return { kind: "missing" };
  }

  const normalizers = [
    (value: string) => value,
    (value: string) => value.trimEnd(),
    (value: string) => value.trim(),
    (value: string) => normalizePunctuation(value.trim()),
  ];
  for (const normalize of exact ? normalizers.slice(0, 1) : normalizers) {
    const sample: number[] = [];
    let occurrences = 0;
    for (let i = searchStart; i <= maxStart; i += 1) {
      if (linesMatch(lines, pattern, i, normalize)) {
        occurrences += 1;
        if (sample.length < AMBIGUOUS_SAMPLE_LIMIT) {
          sample.push(i);
        }
      }
    }
    if (occurrences === 1) {
      return { kind: "found", index: sample[0]! };
    }
    if (occurrences > 1) {
      return { kind: "ambiguous", occurrences, sample };
    }
  }

  return { kind: "missing" };
}

function linesMatch(
  lines: string[],
  pattern: string[],
  start: number,
  normalize: (value: string) => string,
): boolean {
  for (let idx = 0; idx < pattern.length; idx += 1) {
    const line = lines.at(start + idx);
    const expected = pattern.at(idx);
    if (line === undefined || expected === undefined || normalize(line) !== normalize(expected)) {
      return false;
    }
  }
  return true;
}

function normalizePunctuation(value: string): string {
  return value
    .replace(DASH_PUNCTUATION, "-")
    .replace(SINGLE_QUOTE_PUNCTUATION, "'")
    .replace(DOUBLE_QUOTE_PUNCTUATION, '"')
    .replace(SPACE_PUNCTUATION, " ");
}
