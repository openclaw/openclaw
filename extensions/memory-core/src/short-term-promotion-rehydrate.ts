import { createHash } from "node:crypto";
import path from "node:path";
import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  decodeWorkspaceText,
  readWorkspaceFile,
  resolveWorkspacePath,
} from "./memory-workspace-files.js";
import {
  resolveShortTermSourcePathCandidates,
  shortTermRecallSourceIsFile,
} from "./short-term-promotion-record.js";
import type { PromotionCandidate } from "./short-term-promotion-types.js";
import {
  isGenericDailyHeading,
  normalizeSnippet,
  SHORT_TERM_BASENAME_RE,
} from "./short-term-promotion-utils.js";

const PROMOTION_LIST_MARKER_RE = /^(?:\d+\.\s+|[-*+]\s+)/;
const MANAGED_DREAMING_HEADINGS = new Set(["light sleep", "rem sleep"]);

export type PromotionSourceCandidate = Pick<
  PromotionCandidate,
  "key" | "path" | "startLine" | "endLine" | "snippet"
>;

function normalizeRangeSnippet(
  lines: string[],
  startLine: number,
  endLine: number,
  stripListMarkers = false,
): string {
  const startIndex = Math.max(0, startLine - 1);
  const endIndex = Math.min(lines.length, endLine);
  if (startIndex >= endIndex) {
    return "";
  }
  const range = lines.slice(startIndex, endIndex);
  if (!stripListMarkers) {
    return normalizeSnippet(range.join(" "));
  }
  const strippedLines = range.map((line) => {
    const trimmed = line.trim();
    const withoutMarker = trimmed.replace(PROMOTION_LIST_MARKER_RE, "");
    return { text: withoutMarker, hadListMarker: withoutMarker !== trimmed };
  });
  const joiner =
    strippedLines.length > 1 && strippedLines.every((line) => line.hadListMarker) ? "; " : " ";
  return normalizeSnippet(strippedLines.map((line) => line.text).join(joiner));
}

function normalizeDailyHeadingForPromotion(line: string): string | null {
  const match = line.trim().match(/^#{1,6}\s+(.+)$/);
  const heading = match?.[1]?.replace(PROMOTION_LIST_MARKER_RE, "").trim() ?? "";
  const normalized = normalizeSnippet(heading);
  if (
    !normalized ||
    SHORT_TERM_BASENAME_RE.test(normalized) ||
    MANAGED_DREAMING_HEADINGS.has(normalized.toLowerCase()) ||
    isGenericDailyHeading(normalized)
  ) {
    return null;
  }
  return normalized;
}

function buildRelocatedDailyHeadingLookup(lines: string[]): (string | null)[] {
  const headings: (string | null)[] = Array.from({ length: lines.length + 1 }, () => null);
  let currentHeading: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    headings[index + 1] = currentHeading;
    const line = lines[index] ?? "";
    if (DREAMING_FENCE_START_RE.test(line) || DREAMING_FENCE_END_RE.test(line)) {
      currentHeading = null;
      continue;
    }
    if (/^#{1,6}\s+.+$/.test(line.trim())) {
      currentHeading = normalizeDailyHeadingForPromotion(line);
    }
  }
  return headings;
}

function targetSnippetHasHeadingContext(targetSnippet: string, bodySnippet: string): boolean {
  const bodyIndex = targetSnippet.indexOf(bodySnippet);
  return bodyIndex > 0 && sliceUtf16Safe(targetSnippet, 0, bodyIndex).trimEnd().endsWith(":");
}

function extractTargetHeadingBodySnippet(
  targetSnippet: string,
  bodySnippet: string,
): string | null {
  if (!targetSnippet || !bodySnippet || targetSnippet === bodySnippet) {
    return null;
  }
  if (bodySnippet.startsWith(targetSnippet)) {
    return null;
  }
  for (let separatorIndex = targetSnippet.indexOf(": "); separatorIndex > 0;) {
    const targetBody = targetSnippet.slice(separatorIndex + 2);
    if (targetBody && bodySnippet.startsWith(targetBody)) {
      return targetBody;
    }
    separatorIndex = targetSnippet.indexOf(": ", separatorIndex + 2);
  }
  return null;
}

function compareCandidateWindow(targetSnippet: string, windowSnippet: string): number {
  if (!targetSnippet || !windowSnippet) {
    return 0;
  }
  if (windowSnippet === targetSnippet) {
    return 3;
  }
  if (windowSnippet.includes(targetSnippet)) {
    return 2;
  }
  if (targetSnippet.includes(windowSnippet)) {
    return 1;
  }
  return 0;
}

function relocateCandidateRange(
  lines: string[],
  candidate: PromotionSourceCandidate,
): { startLine: number; endLine: number; snippet: string } | null {
  const targetSnippet = normalizeSnippet(candidate.snippet);
  const preferredSpan = Math.max(1, candidate.endLine - candidate.startLine + 1);
  const exactSnippet = normalizeRangeSnippet(lines, candidate.startLine, candidate.endLine);
  if (!targetSnippet || exactSnippet === targetSnippet) {
    return exactSnippet
      ? { startLine: candidate.startLine, endLine: candidate.endLine, snippet: exactSnippet }
      : null;
  }

  const maxSpan = Math.min(lines.length, Math.max(preferredSpan + 3, 8));
  const headingLookup = buildRelocatedDailyHeadingLookup(lines);
  let bestMatch:
    | { startLine: number; endLine: number; snippet: string; quality: number; distance: number }
    | undefined;
  for (let startIndex = 0; startIndex < lines.length; startIndex += 1) {
    for (let span = 1; span <= maxSpan && startIndex + span <= lines.length; span += 1) {
      const startLine = startIndex + 1;
      const endLine = startIndex + span;
      const snippet = normalizeRangeSnippet(lines, startLine, endLine);
      const comparison = compareCandidateWindow(targetSnippet, snippet);
      const listMarkerFreeSnippet = normalizeRangeSnippet(lines, startLine, endLine, true);
      const heading = headingLookup[startLine];
      const listMarkerFreeMatchSnippet =
        heading && listMarkerFreeSnippet
          ? `${heading}: ${listMarkerFreeSnippet}`
          : listMarkerFreeSnippet;
      const listMarkerFreeComparison =
        listMarkerFreeSnippet === snippet
          ? 0
          : compareCandidateWindow(targetSnippet, listMarkerFreeSnippet);
      const listMarkerFreeContextComparison =
        listMarkerFreeMatchSnippet === listMarkerFreeSnippet
          ? 0
          : compareCandidateWindow(targetSnippet, listMarkerFreeMatchSnippet);
      const targetHeadingBodySnippet = extractTargetHeadingBodySnippet(
        targetSnippet,
        listMarkerFreeSnippet,
      );
      const targetHeadingBodyComparison =
        targetHeadingBodySnippet && listMarkerFreeMatchSnippet !== listMarkerFreeSnippet
          ? compareCandidateWindow(targetHeadingBodySnippet, listMarkerFreeSnippet)
          : 0;
      let bestComparison = comparison;
      let matchedSnippet = snippet;
      if (
        targetHeadingBodyComparison > 0 &&
        targetHeadingBodyComparison >= comparison &&
        targetHeadingBodyComparison >= listMarkerFreeComparison
      ) {
        bestComparison = targetHeadingBodyComparison;
        matchedSnippet = listMarkerFreeMatchSnippet;
      } else if (
        listMarkerFreeContextComparison > comparison &&
        listMarkerFreeContextComparison >= listMarkerFreeComparison
      ) {
        bestComparison = listMarkerFreeContextComparison;
        matchedSnippet = listMarkerFreeMatchSnippet;
      } else if (listMarkerFreeComparison > comparison) {
        bestComparison = listMarkerFreeComparison;
        matchedSnippet = targetSnippetHasHeadingContext(targetSnippet, listMarkerFreeSnippet)
          ? listMarkerFreeMatchSnippet
          : listMarkerFreeSnippet;
      }
      if (bestComparison === 0) {
        continue;
      }
      const distance = Math.abs(startLine - candidate.startLine);
      if (
        !bestMatch ||
        bestComparison > bestMatch.quality ||
        (bestComparison === bestMatch.quality && distance < bestMatch.distance) ||
        (bestComparison === bestMatch.quality &&
          distance === bestMatch.distance &&
          Math.abs(span - preferredSpan) <
            Math.abs(bestMatch.endLine - bestMatch.startLine + 1 - preferredSpan))
      ) {
        bestMatch = {
          startLine,
          endLine,
          snippet: matchedSnippet,
          quality: bestComparison,
          distance,
        };
      }
    }
  }

  if (!bestMatch) {
    return null;
  }
  return {
    startLine: bestMatch.startLine,
    endLine: bestMatch.endLine,
    snippet: bestMatch.snippet,
  };
}

const DREAMING_FENCE_START_RE = /<!--\s*openclaw:dreaming:[a-z][a-z0-9-]*:start\s*-->/i;
const DREAMING_FENCE_END_RE = /<!--\s*openclaw:dreaming:[a-z][a-z0-9-]*:end\s*-->/i;

function lineRangeOverlapsDreamingFence(
  lines: string[],
  startLine: number,
  endLine: number,
): boolean {
  if (lines.length === 0) {
    return false;
  }
  const safeStart = Math.max(1, Math.min(startLine, lines.length));
  const safeEnd = Math.max(safeStart, Math.min(endLine, lines.length));
  let insideFence = false;
  for (let i = 0; i < safeEnd; i += 1) {
    const line = lines[i] ?? "";
    const oneIndexed = i + 1;
    const isStart = DREAMING_FENCE_START_RE.test(line);
    const isEnd = DREAMING_FENCE_END_RE.test(line);
    // Marker lines are managed content too; promoting them would leak
    // dreaming scratchwork into MEMORY.md.
    if ((isStart || isEnd || insideFence) && oneIndexed >= safeStart && oneIndexed <= safeEnd) {
      return true;
    }
    if (isStart || isEnd) {
      insideFence = isStart;
    }
  }
  return false;
}

type PromotionSourceIdentity = {
  sourcePath: string;
  sourceRelativePath: string;
  sourceFingerprint: string;
};

type PromotionSourceFile = {
  identity: PromotionSourceIdentity;
  text: string;
  lines: string[];
};

export function createPromotionSourceReader(workspaceDir: string) {
  const sources = new Map<string, Promise<PromotionSourceFile | null>>();
  let workspacePath: Promise<string> | undefined;
  return {
    read(sourcePath: string): Promise<PromotionSourceFile | null> {
      const cached = sources.get(sourcePath);
      if (cached) {
        return cached;
      }
      const pending = (async () => {
        if (!(await shortTermRecallSourceIsFile(workspaceDir, sourcePath))) {
          return null;
        }
        const physicalSourcePath = await resolveWorkspacePath(workspaceDir, sourcePath);
        const bytes = await readWorkspaceFile(workspaceDir, physicalSourcePath);
        const text = decodeWorkspaceText(bytes, sourcePath);
        workspacePath ??= resolveWorkspacePath(workspaceDir, workspaceDir);
        return {
          identity: {
            sourcePath,
            sourceRelativePath: path
              .relative(await workspacePath, physicalSourcePath)
              .replaceAll(path.sep, "/"),
            sourceFingerprint: createHash("sha256").update(bytes).digest("hex"),
          },
          text,
          lines: text.split(/\r?\n/),
        };
      })();
      sources.set(sourcePath, pending);
      return pending;
    },
    clear() {
      sources.clear();
      workspacePath = undefined;
    },
  };
}

export type RehydratedPromotionCandidate = PromotionSourceIdentity & {
  range: Pick<PromotionCandidate, "startLine" | "endLine" | "snippet">;
};

export type PreparedPromotionCandidate = {
  candidate: PromotionSourceCandidate;
  source: RehydratedPromotionCandidate | null;
  invalidUtf8: boolean;
};

export function promotionSourceCandidateMatches(
  left: PromotionSourceCandidate,
  right: PromotionSourceCandidate,
): boolean {
  return (
    left.path === right.path &&
    left.startLine === right.startLine &&
    left.endLine === right.endLine &&
    left.snippet === right.snippet
  );
}

export async function rehydratePromotionCandidate(
  workspaceDir: string,
  candidate: PromotionSourceCandidate,
  onInvalidUtf8?: (sourcePath: string, error: string) => void,
  sourceReader = createPromotionSourceReader(workspaceDir),
): Promise<RehydratedPromotionCandidate | null> {
  const sourcePaths = resolveShortTermSourcePathCandidates(workspaceDir, candidate.path);
  for (const sourcePath of sourcePaths) {
    let source: PromotionSourceFile | null;
    try {
      source = await sourceReader.read(sourcePath);
    } catch (err) {
      if (extractErrorCode(err) === "ENOENT") {
        continue;
      }
      if (extractErrorCode(err) === "ERR_INVALID_UTF8" && onInvalidUtf8) {
        onInvalidUtf8(sourcePath, formatErrorMessage(err));
        continue;
      }
      throw err;
    }

    if (!source) {
      continue;
    }
    const { lines } = source;
    const relocated = relocateCandidateRange(lines, candidate);
    if (!relocated) {
      continue;
    }
    // Managed dreaming blocks in daily memory files are scratchwork, not durable
    // content. If rehydration lands inside an openclaw:dreaming fence (for example
    // because file edits shifted lines between ranking and apply), refuse the
    // candidate so dream artifacts cannot be promoted into MEMORY.md.
    if (lineRangeOverlapsDreamingFence(lines, relocated.startLine, relocated.endLine)) {
      continue;
    }
    return {
      ...source.identity,
      range: relocated,
    };
  }
  return null;
}
