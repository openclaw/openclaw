import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { levenshteinDistance } from "../../../shared/levenshtein-distance.js";
import { countNewlines, detectLineEnding, normalizeToLF } from "../../line-endings.js";
import { ToolInputError } from "../../tool-input-error.js";
import { prepareFileDiff, type FileDiff } from "./file-diff.js";

interface TextReplacement {
  matchIndex: number;
  matchLength: number;
  newText: string;
}

interface LineSpan {
  start: number;
  end: number;
}

function getLineSpans(content: string): LineSpan[] {
  let offset = 0;
  return (content.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
    const span = { start: offset, end: offset + line.length };
    offset = span.end;
    return span;
  });
}

function findReplacementLine(lines: LineSpan[], offset: number, includeEnd: boolean): number {
  let lower = 0;
  let upper = lines.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    const line = lines[middle]!;
    if (line.end < offset || (!includeEnd && line.end === offset)) {
      lower = middle + 1;
    } else {
      upper = middle;
    }
  }
  return lower;
}

function getReplacementLineRange(lines: LineSpan[], replacement: TextReplacement) {
  const startLine = findReplacementLine(lines, replacement.matchIndex, false);
  const endLine = findReplacementLine(
    lines,
    replacement.matchIndex + replacement.matchLength,
    true,
  );
  if (
    !lines[startLine] ||
    replacement.matchIndex < lines[startLine].start ||
    endLine >= lines.length
  ) {
    throw new Error("Replacement range is outside the base content.");
  }
  return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content: string, replacements: TextReplacement[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const replacement of replacements) {
    const matchIndex = replacement.matchIndex;
    parts.push(content.slice(cursor, matchIndex), replacement.newText);
    cursor = matchIndex + replacement.matchLength;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
}

type LineTerminator = "\r\n" | "\r" | "\n";

function getLineTerminator(line: string | undefined): LineTerminator | undefined {
  if (line === undefined) {
    return undefined;
  }
  if (line.endsWith("\r\n")) {
    return "\r\n";
  }
  if (line.endsWith("\n")) {
    return "\n";
  }
  return line.endsWith("\r") ? "\r" : undefined;
}

function restoreNormalizedLineEndings(
  normalizedContent: string,
  sourceLines: string[],
  fallback: LineTerminator,
): string {
  let sourceIndex = 0;
  return normalizedContent.replace(/\n/g, () => {
    const source = sourceLines[sourceIndex] ?? sourceLines.at(-1);
    sourceIndex++;
    return getLineTerminator(source) ?? fallback;
  });
}

function applyReplacementsPreservingLineEndings(
  originalContent: string,
  baseContent: string,
  replacements: TextReplacement[],
): string {
  const originalLines = originalContent.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g) ?? [];
  const baseLines = getLineSpans(baseContent);
  if (originalLines.length !== baseLines.length) {
    throw new Error(
      "Cannot preserve original line endings because the base content has a different line count.",
    );
  }

  const fileFallback = detectLineEnding(originalContent);
  const originalOffsets = [0];
  for (const line of originalLines) {
    originalOffsets.push(originalOffsets.at(-1)! + line.length);
  }
  const restoredReplacements = replacements.map((replacement) => {
    const { startLine, endLine } = getReplacementLineRange(baseLines, replacement);
    const matchEnd = replacement.matchIndex + replacement.matchLength;
    const restoredStart =
      originalOffsets[startLine]! + replacement.matchIndex - baseLines[startLine]!.start;
    const restoredEnd =
      matchEnd === baseLines[endLine - 1]!.end
        ? originalOffsets[endLine]!
        : originalOffsets[endLine - 1]! + matchEnd - baseLines[endLine - 1]!.start;
    const replacementSource = originalLines.slice(startLine, endLine);
    const replacementFallback =
      getLineTerminator(replacementSource[0]) ??
      getLineTerminator(originalLines[startLine - 1]) ??
      fileFallback;
    const consumedTerminatorCount = countNewlines(
      baseContent.slice(replacement.matchIndex, matchEnd),
    );
    const replacementTerminatorCount = countNewlines(replacement.newText);
    const terminatorSources = replacementSource.slice(0, Math.max(1, consumedTerminatorCount));
    const sourceOffset = Math.max(0, terminatorSources.length - replacementTerminatorCount);
    return {
      matchIndex: restoredStart,
      matchLength: restoredEnd - restoredStart,
      newText: restoreNormalizedLineEndings(
        replacement.newText,
        terminatorSources.slice(sourceOffset),
        replacementFallback,
      ),
    };
  });
  return applyReplacements(originalContent, restoredReplacements);
}

interface FuzzyBoundary {
  readonly start?: number;
  readonly end?: number;
}

interface FuzzyNormalizedFile {
  text: string;
  boundaryAt?: (offset: number) => FuzzyBoundary | undefined;
}

const fuzzyGraphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const NON_ASCII_RE = /[\u0080-\uFFFF]/;

function isAsciiLineWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0b || code === 0x0c;
}

function findTrimmedLineEnd(text: string, lineStart: number, lineEnd: number): number {
  let end = lineEnd;
  while (end > lineStart) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0x80) {
      return lineStart + text.slice(lineStart, end).trimEnd().length;
    }
    if (!isAsciiLineWhitespace(code)) {
      return end;
    }
    end -= 1;
  }
  return end;
}

function trimTrailingLineWhitespace(text: string, trimFinalLine: boolean): string {
  let result = "";
  let segmentStart = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newlineIndex = text.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    if (trimFinalLine || newlineIndex !== -1) {
      const trimmedEnd = findTrimmedLineEnd(text, lineStart, lineEnd);
      if (trimmedEnd < lineEnd) {
        result += text.slice(segmentStart, trimmedEnd);
        segmentStart = lineEnd;
      }
    }
    if (newlineIndex === -1) {
      break;
    }
    lineStart = newlineIndex + 1;
  }
  return segmentStart === 0 ? text : result + text.slice(segmentStart);
}

function foldFuzzyCharacters(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function normalizeForFuzzyMatch(text: string, trimFinalLine = true): string {
  if (!NON_ASCII_RE.test(text)) {
    return trimTrailingLineWhitespace(text, trimFinalLine);
  }
  return foldFuzzyCharacters(trimTrailingLineWhitespace(text.normalize("NFKC"), trimFinalLine));
}

function buildNfkcBoundaries(
  text: string,
  authoritativeNfkc: string,
): Array<FuzzyBoundary | undefined> | undefined {
  const boundaries: Array<FuzzyBoundary | undefined> = [];
  const normalizedSegments: string[] = [];
  let normalizedOffset = 0;

  for (const segment of fuzzyGraphemeSegmenter.segment(text)) {
    const sourceStart = segment.index;
    const sourceEnd = sourceStart + segment.segment.length;
    const normalizedSegment = segment.segment.normalize("NFKC");
    normalizedSegments.push(normalizedSegment);

    const boundary = boundaries[normalizedOffset] ?? {};
    if (normalizedSegment.length === 0) {
      boundaries[normalizedOffset] = {
        end: boundary.end ?? sourceStart,
        start: sourceEnd,
      };
      continue;
    }

    boundaries[normalizedOffset] = {
      start: boundary.start ?? sourceStart,
      end: boundary.end ?? sourceStart,
    };
    normalizedOffset += normalizedSegment.length;
    boundaries[normalizedOffset] = { start: sourceEnd, end: sourceEnd };
  }

  if (normalizedSegments.join("") !== authoritativeNfkc) {
    return undefined;
  }
  return boundaries;
}

function collectLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

function findLineIndex(lineStarts: readonly number[], offset: number): number {
  let lower = 0;
  let upper = lineStarts.length - 1;
  while (lower < upper) {
    const middle = Math.floor((lower + upper + 1) / 2);
    if (lineStarts[middle]! <= offset) {
      lower = middle;
    } else {
      upper = middle - 1;
    }
  }
  return lower;
}

function shiftBoundary(
  boundary: FuzzyBoundary | undefined,
  baseOffset: number,
): FuzzyBoundary | undefined {
  if (!boundary) {
    return undefined;
  }
  return {
    ...(boundary.start !== undefined ? { start: baseOffset + boundary.start } : {}),
    ...(boundary.end !== undefined ? { end: baseOffset + boundary.end } : {}),
  };
}

function buildLineBoundaryLookup(
  sourceLine: string,
  sourceStart: number,
  expectedNormalizedLength: number,
): ((localOffset: number) => FuzzyBoundary | undefined) | null {
  if (!NON_ASCII_RE.test(sourceLine)) {
    const keptLength = sourceLine.trimEnd().length;
    if (keptLength !== expectedNormalizedLength) {
      return null;
    }
    const sourceEnd = sourceStart + sourceLine.length;
    return (localOffset) => {
      if (localOffset < 0 || localOffset > keptLength) {
        return undefined;
      }
      if (localOffset === keptLength && keptLength < sourceLine.length) {
        return { end: sourceStart + keptLength, start: sourceEnd };
      }
      return { start: sourceStart + localOffset, end: sourceStart + localOffset };
    };
  }
  const lineNfkc = sourceLine.normalize("NFKC");
  const keptLength = lineNfkc.trimEnd().length;
  if (keptLength !== expectedNormalizedLength) {
    return null;
  }
  if (sourceLine.length === 0) {
    return (localOffset) =>
      localOffset === 0 ? { start: sourceStart, end: sourceStart } : undefined;
  }
  if (lineNfkc === sourceLine && keptLength === sourceLine.length) {
    const segments = fuzzyGraphemeSegmenter.segment(sourceLine);
    return (localOffset) => {
      if (localOffset < 0 || localOffset > sourceLine.length) {
        return undefined;
      }
      return localOffset === sourceLine.length ||
        segments.containing(localOffset)?.index === localOffset
        ? { start: sourceStart + localOffset, end: sourceStart + localOffset }
        : undefined;
    };
  }
  const nfkcBoundaries = buildNfkcBoundaries(sourceLine, lineNfkc);
  if (!nfkcBoundaries) {
    return null;
  }
  return (localOffset) => {
    if (localOffset < 0 || localOffset > keptLength) {
      return undefined;
    }
    if (localOffset === keptLength && keptLength < lineNfkc.length) {
      const beforeTrim = nfkcBoundaries[keptLength];
      const afterTrim = nfkcBoundaries[lineNfkc.length];
      return {
        ...(afterTrim?.start !== undefined ? { start: sourceStart + afterTrim.start } : {}),
        ...(beforeTrim?.end !== undefined ? { end: sourceStart + beforeTrim.end } : {}),
      };
    }
    return shiftBoundary(nfkcBoundaries[localOffset], sourceStart);
  };
}

function buildFuzzyBoundaryLookup(
  text: string,
  normalizedText: string,
): FuzzyNormalizedFile["boundaryAt"] {
  if (!NON_ASCII_RE.test(text) && normalizedText.length === text.length) {
    return (offset) =>
      offset >= 0 && offset <= text.length ? { start: offset, end: offset } : undefined;
  }
  const sourceLineStarts = collectLineStarts(text);
  const normalizedLineStarts = collectLineStarts(normalizedText);
  if (sourceLineStarts.length !== normalizedLineStarts.length) {
    return undefined;
  }
  const lineLookups = new Map<
    number,
    ((localOffset: number) => FuzzyBoundary | undefined) | null
  >();
  return (offset) => {
    if (offset < 0 || offset > normalizedText.length) {
      return undefined;
    }
    const lineIndex = findLineIndex(normalizedLineStarts, offset);
    const normStart = normalizedLineStarts[lineIndex]!;
    const normEnd =
      lineIndex + 1 < normalizedLineStarts.length
        ? normalizedLineStarts[lineIndex + 1]! - 1
        : normalizedText.length;
    let lookup = lineLookups.get(lineIndex);
    if (lookup === undefined) {
      const sourceStart = sourceLineStarts[lineIndex]!;
      const sourceEnd =
        lineIndex + 1 < sourceLineStarts.length
          ? sourceLineStarts[lineIndex + 1]! - 1
          : text.length;
      lookup = buildLineBoundaryLookup(
        text.slice(sourceStart, sourceEnd),
        sourceStart,
        normEnd - normStart,
      );
      lineLookups.set(lineIndex, lookup);
    }
    return lookup ? lookup(offset - normStart) : undefined;
  };
}

export interface Edit {
  oldText: string;
  newText: string;
}

interface MatchedEdit extends TextReplacement {
  editIndex: number;
}

const EDIT_CANDIDATE_LIMIT = 3;
const EDIT_CANDIDATE_MAX_LINES = 1000;
const EDIT_CANDIDATE_MAX_SCAN_CHARS = 128 * 1024;
const EDIT_CANDIDATE_MAX_LINE_CHARS = 120;
const EDIT_CANDIDATE_MIN_SCORE = 0.45;

interface CandidateLine {
  line: string;
  truncated: boolean;
}

interface EditCandidate extends CandidateLine {
  lineNumber: number;
  score: number;
}

function getBoundedLines(text: string, maxLines: number, maxScanChars: number): CandidateLine[] {
  let offset = 0;
  return truncateUtf16Safe(text, maxScanChars)
    .split("\n", maxLines)
    .map((source) => {
      const line = truncateUtf16Safe(source, EDIT_CANDIDATE_MAX_LINE_CHARS);
      const end = offset + line.length;
      offset += source.length + 1;
      return { line, truncated: end < text.length && text[end] !== "\n" };
    });
}

function scoreCandidate(expected: string, candidate: string, minScore: number): number {
  const normalizedCandidate = candidate.trim();
  const maxLength = Math.max(expected.length, normalizedCandidate.length);
  const distance = levenshteinDistance(
    expected,
    normalizedCandidate,
    Math.ceil((1 - minScore) * maxLength),
  );
  return distance === null ? 0 : 1 - distance / maxLength;
}

function describeIndentation(line: string): string {
  const indentation = line.match(/^[ \t]*/)?.[0] ?? "";
  if (!indentation) {
    return "none";
  }
  const tabs = indentation.match(/\t/g)?.length ?? 0;
  const spaces = indentation.length - tabs;
  return tabs === 0 ? `${spaces} spaces` : `${spaces} spaces and ${tabs} tabs`;
}

function firstDifferenceIndex(left: string, right: string): number {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index++) {
    if (left.charAt(index) !== right.charAt(index)) {
      return index;
    }
  }
  return left.length === right.length ? -1 : sharedLength;
}

function describeIndentationDifference(expected: string, found: string): string | undefined {
  if (expected.match(/^[ \t]*/)?.[0] !== found.match(/^[ \t]*/)?.[0]) {
    return `indentation differs (expected ${describeIndentation(expected)}, found ${describeIndentation(found)})`;
  }
  return undefined;
}

function describeCandidateDifference(expected: string, found: string): string {
  const indentation = describeIndentationDifference(expected, found);
  if (indentation) {
    return indentation;
  }

  const expectedBackslashes = expected.match(/\\/g)?.length ?? 0;
  const foundBackslashes = found.match(/\\/g)?.length ?? 0;
  if (expectedBackslashes !== foundBackslashes) {
    return `escaping differs (expected ${expectedBackslashes} backslashes, found ${foundBackslashes})`;
  }

  const differenceIndex = firstDifferenceIndex(expected, found);
  return differenceIndex === -1
    ? "this line matches; surrounding lines differ"
    : `first difference at column ${differenceIndex + 1}`;
}

export function getCandidateHint(
  content: string,
  oldText: string,
  firstLineNumber = 1,
  sourceKind: "file" | "staged" = "file",
): string {
  const { line: expected, truncated: expectedTruncated } = getBoundedLines(
    oldText,
    32,
    4096,
  ).reduce((best, item) => (item.line.trim().length > best.line.trim().length ? item : best), {
    line: "",
    truncated: false,
  });
  const normalizedExpected = expected.trim();
  if (!normalizedExpected) {
    return "";
  }
  const candidates: EditCandidate[] = [];
  getBoundedLines(content, EDIT_CANDIDATE_MAX_LINES, EDIT_CANDIDATE_MAX_SCAN_CHARS).forEach(
    ({ line, truncated }, index) => {
      const score = scoreCandidate(
        normalizedExpected,
        line,
        candidates[EDIT_CANDIDATE_LIMIT - 1]?.score ?? EDIT_CANDIDATE_MIN_SCORE,
      );
      if (score >= EDIT_CANDIDATE_MIN_SCORE) {
        candidates.push({ lineNumber: index + firstLineNumber, line, truncated, score });
        candidates.sort((left, right) => right.score - left.score);
        candidates.length = Math.min(candidates.length, EDIT_CANDIDATE_LIMIT);
      }
    },
  );
  if (candidates.length === 0) {
    return "";
  }
  const expectedDisplay = JSON.stringify(expected);
  return (
    "\nClosest matching lines:\n" +
    candidates
      .map((candidate) => {
        const location = `near line ${candidate.lineNumber}${sourceKind === "staged" ? " in staged text" : ""}`;
        const foundDisplay = JSON.stringify(candidate.line);
        if (candidate.score === 1 && (expectedTruncated || candidate.truncated)) {
          const indentation = describeIndentationDifference(expected, candidate.line);
          const comparison =
            expected === candidate.line
              ? "matching prefix only"
              : `matching prefix only after trimming${indentation ? `; ${indentation}` : ""}`;
          return [
            `  ${location} (${comparison}):`,
            `    expected: ${expectedDisplay}`,
            `    found:    ${foundDisplay}`,
            "    hint: Preview truncated. Check the full line.",
          ].join("\n");
        }
        const differenceIndex = firstDifferenceIndex(expectedDisplay, foundDisplay);
        const markerIndex =
          differenceIndex === -1
            ? Math.min(expectedDisplay.length, foundDisplay.length)
            : differenceIndex;
        const markerWidth = Math.max(
          1,
          Math.min(12, Math.max(expectedDisplay.length, foundDisplay.length) - markerIndex),
        );
        return [
          `  ${location} (${Math.round(candidate.score * 100)}% match):`,
          `    expected: ${expectedDisplay}`,
          `    found:    ${foundDisplay}`,
          `              ${" ".repeat(markerIndex)}${"^".repeat(markerWidth)}`,
          `    hint: ${describeCandidateDifference(expected, candidate.line)}`,
        ].join("\n");
      })
      .join("\n")
  );
}

function getUnsafeFuzzyBoundaryError(path: string, editIndex: number, totalEdits: number): Error {
  const target = totalEdits === 1 ? "The fuzzy match" : `The fuzzy match for edits[${editIndex}]`;
  return new ToolInputError(
    `${target} in ${path} crosses an ambiguous Unicode-normalization or trimmed-whitespace boundary. Copy the exact source text or use a span whose normalized boundaries map cleanly.`,
  );
}

function matchFuzzyLength(content: string, at: number, trimmed: string, untrimmed?: string) {
  const end = at + trimmed.length;
  if (!untrimmed || end === content.length || content[end] === "\n") {
    return trimmed.length;
  }
  return content.startsWith(untrimmed, at) ? untrimmed.length : 0;
}

function consumeMatchingTrailingWhitespace(
  content: string,
  end: number,
  requestedTrailing: string,
): number {
  const newlineIndex = content.indexOf("\n", end);
  const sourceTrailing = content.slice(end, newlineIndex === -1 ? content.length : newlineIndex);
  let offset = 0;
  for (const segment of fuzzyGraphemeSegmenter.segment(sourceTrailing)) {
    const folded = foldFuzzyCharacters(segment.segment.normalize("NFKC"));
    if (!requestedTrailing.startsWith(folded, offset)) {
      return end;
    }
    offset += folded.length;
    if (offset === requestedTrailing.length) {
      return end + segment.index + segment.segment.length;
    }
  }
  return end;
}

function applyEdits(normalizedContent: string, edits: Edit[], path: string) {
  const normalizedEdits = edits.map((edit) => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText),
  }));

  for (const [i, edit] of normalizedEdits.entries()) {
    if (edit.oldText.length === 0) {
      throw new ToolInputError(
        normalizedEdits.length === 1
          ? `oldText must not be empty in ${path}.`
          : `edits[${i}].oldText must not be empty in ${path}.`,
      );
    }
  }

  let fuzzyFile: FuzzyNormalizedFile | undefined;
  const matchedEdits: MatchedEdit[] = [];
  for (const [i, edit] of normalizedEdits.entries()) {
    let matchIndex = normalizedContent.indexOf(edit.oldText);
    let matchLength = edit.oldText.length;
    const fuzzy = matchIndex === -1;
    let searchContent = normalizedContent;
    let searchText = edit.oldText;
    let untrimmedText: string | undefined;
    if (fuzzy) {
      fuzzyFile ??= { text: normalizeForFuzzyMatch(normalizedContent) };
      searchContent = fuzzyFile.text;
      searchText = normalizeForFuzzyMatch(edit.oldText);
      const rawText = normalizeForFuzzyMatch(edit.oldText, false);
      untrimmedText = rawText.length > searchText.length ? rawText : undefined;
      matchIndex = searchContent.indexOf(searchText);
    }

    if (!searchText) {
      throw getUnsafeFuzzyBoundaryError(path, i, normalizedEdits.length);
    }
    let occurrences = 0;
    const firstCandidate = matchIndex;
    matchIndex = -1;
    for (let at = firstCandidate; at !== -1; at = searchContent.indexOf(searchText, at + 1)) {
      const length = matchFuzzyLength(searchContent, at, searchText, untrimmedText);
      if (length) {
        matchIndex = at;
        matchLength = length;
        occurrences++;
      }
    }
    if (occurrences > 1) {
      throw new ToolInputError(
        normalizedEdits.length === 1
          ? `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
          : `Found ${occurrences} occurrences of edits[${i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
      );
    }
    if (matchIndex === -1) {
      const prefix =
        normalizedEdits.length === 1
          ? "Could not find the exact text"
          : `Could not find edits[${i}]`;
      const hint = getCandidateHint(normalizedContent, edit.oldText);
      throw new ToolInputError(
        `${prefix} in ${path}. The old text must match exactly including all whitespace and newlines.${hint}`,
      );
    }
    if (fuzzy && fuzzyFile) {
      fuzzyFile.boundaryAt ??= buildFuzzyBoundaryLookup(normalizedContent, fuzzyFile.text);
      const start = fuzzyFile.boundaryAt?.(matchIndex)?.start;
      const rawEnd = fuzzyFile.boundaryAt?.(matchIndex + matchLength)?.end;
      if (start === undefined || rawEnd === undefined) {
        throw getUnsafeFuzzyBoundaryError(path, i, normalizedEdits.length);
      }
      const end =
        untrimmedText && matchLength < untrimmedText.length
          ? consumeMatchingTrailingWhitespace(
              normalizedContent,
              rawEnd,
              untrimmedText.slice(searchText.length),
            )
          : rawEnd;
      matchIndex = start;
      matchLength = end - start;
    }

    matchedEdits.push({
      editIndex: i,
      matchIndex,
      matchLength,
      newText: edit.newText,
    });
  }

  matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matchedEdits.length; i++) {
    const previous = matchedEdits[i - 1]!;
    const current = matchedEdits[i]!;
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new ToolInputError(
        `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
      );
    }
  }

  return {
    newContent: applyReplacements(normalizedContent, matchedEdits),
    replacements: matchedEdits,
  };
}

type FileEditPlan =
  | { changed: false; message: string }
  | { changed: true; content: string; editCount: number; receipt: FileDiff };

export function prepareFileEdit(content: string, edits: Edit[], path: string): FileEditPlan {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = content.slice(bom.length);
  const normalized = normalizeToLF(text);
  const noOpEdits: Edit[] = [];
  const realEdits: Edit[] = [];
  for (const edit of edits) {
    if (edit.oldText === edit.newText) {
      applyEdits(normalized, [edit], path);
      noOpEdits.push(edit);
    } else {
      realEdits.push(edit);
    }
  }
  if (noOpEdits.length > 0) {
    applyEdits(normalized, noOpEdits, path);
  }
  const exactNoOpEdits = noOpEdits.filter((edit) =>
    normalized.includes(normalizeToLF(edit.oldText)),
  );
  if (exactNoOpEdits.length > 0 && realEdits.length > 0) {
    applyEdits(normalized, [...exactNoOpEdits, ...realEdits], path);
  }
  if (realEdits.length === 0) {
    return {
      changed: false,
      message: `No changes made to ${path}. The replacement text is identical to the original.`,
    };
  }
  const { newContent, replacements } = applyEdits(normalized, realEdits, path);
  if (normalized === newContent) {
    return {
      changed: false,
      message: `No changes made to ${path}. The replacement produced identical content.`,
    };
  }
  let finalContent = newContent;
  if (text !== normalized) {
    finalContent = applyReplacementsPreservingLineEndings(text, normalized, replacements);
    if (normalizeToLF(finalContent) !== newContent) {
      throw new Error("Line-ending restoration changed the normalized edit result.");
    }
  }
  const receipt = prepareFileDiff(path, normalized, newContent);
  if (!receipt) {
    throw new Error("Unbounded edit diff did not produce a patch");
  }
  return { changed: true, content: bom + finalContent, editCount: realEdits.length, receipt };
}
