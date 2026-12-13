import { createHash } from "node:crypto";
import { constants } from "node:os";
import path from "node:path";
import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  decodeWorkspaceText,
  readDailyFileProvenance,
  readWorkspaceFile,
  resolveWorkspaceReadPath,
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

const DREAMING_FENCE_START_RE = /<!--\s*openclaw:dreaming:[a-z][a-z0-9-]*:start\s*-->/i;
const DREAMING_FENCE_END_RE = /<!--\s*openclaw:dreaming:[a-z][a-z0-9-]*:end\s*-->/i;

function classifySourceLines(lines: string[]) {
  const headings: (string | null)[] = [null];
  const managedCounts = [0];
  let currentHeading: string | null = null;
  let insideFence = false;
  let managedCount = 0;
  for (const line of lines) {
    const isStart = DREAMING_FENCE_START_RE.test(line);
    const isEnd = DREAMING_FENCE_END_RE.test(line);
    const managed = isStart || isEnd || insideFence;
    headings.push(currentHeading);
    if (managed) {
      managedCount += 1;
    }
    managedCounts.push(managedCount);
    if (isStart || isEnd) {
      insideFence = isStart;
      currentHeading = null;
    } else if (!managed && /^#{1,6}\s+.+$/.test(line.trim())) {
      currentHeading = normalizeDailyHeadingForPromotion(line);
    }
  }
  return {
    headings,
    overlapsManagedRange: (startLine: number, endLine: number) =>
      managedCounts[Math.min(lines.length, endLine)] !==
      managedCounts[Math.min(lines.length, Math.max(0, startLine - 1))],
  };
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
  source: PromotionSourceFile,
  candidate: PromotionSourceCandidate,
): { startLine: number; endLine: number; snippet: string } | null {
  const { lines } = source;
  const { headings, overlapsManagedRange } = (source.lineClassification ??=
    classifySourceLines(lines));
  const targetSnippet = normalizeSnippet(candidate.snippet);
  const preferredSpan = Math.max(1, candidate.endLine - candidate.startLine + 1);
  if (!overlapsManagedRange(candidate.startLine, candidate.endLine)) {
    const exactSnippet = normalizeRangeSnippet(lines, candidate.startLine, candidate.endLine);
    if (exactSnippet && (!targetSnippet || exactSnippet === targetSnippet)) {
      return { startLine: candidate.startLine, endLine: candidate.endLine, snippet: exactSnippet };
    }
  }
  if (!targetSnippet) {
    return null;
  }

  const maxSpan = Math.min(lines.length, Math.max(preferredSpan + 3, 8));
  let bestMatch:
    | { startLine: number; endLine: number; snippet: string; quality: number; distance: number }
    | undefined;
  for (let startIndex = 0; startIndex < lines.length; startIndex += 1) {
    for (let span = 1; span <= maxSpan && startIndex + span <= lines.length; span += 1) {
      const startLine = startIndex + 1;
      const endLine = startIndex + span;
      if (overlapsManagedRange(startLine, endLine)) {
        break;
      }
      const snippet = normalizeRangeSnippet(lines, startLine, endLine);
      const comparison = compareCandidateWindow(targetSnippet, snippet);
      const listMarkerFreeSnippet = normalizeRangeSnippet(lines, startLine, endLine, true);
      const heading = headings[startLine];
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

type PromotionSourceIdentity = {
  sourcePath: string;
  sourceRelativePath: string;
  sourceFingerprint: string;
};

type PromotionSourceFile = {
  identity: PromotionSourceIdentity;
  text: string;
  lines: string[];
  lineClassification?: ReturnType<typeof classifySourceLines>;
};

export function createPromotionSourceReader(
  workspaceDir: string,
  provenance?: Awaited<ReturnType<typeof readDailyFileProvenance>>,
) {
  let workspacePath: Promise<string> | undefined;
  let records = provenance && Promise.resolve(provenance);
  async function resolve(sourcePath: string) {
    if (!(await shortTermRecallSourceIsFile(workspaceDir, sourcePath))) {
      return null;
    }
    const physicalSourcePath = await resolveWorkspaceReadPath(workspaceDir, sourcePath);
    workspacePath ??= resolveWorkspaceReadPath(workspaceDir, workspaceDir);
    const sourceRelativePath = path
      .relative(await workspacePath, physicalSourcePath)
      .replaceAll(path.sep, "/");
    let pending: Promise<PromotionSourceFile> | undefined;
    async function load() {
      const bytes = await readWorkspaceFile(workspaceDir, physicalSourcePath);
      const text = decodeWorkspaceText(bytes, sourcePath);
      return {
        identity: {
          sourcePath,
          sourceRelativePath,
          sourceFingerprint: createHash("sha256").update(bytes).digest("hex"),
        },
        text,
        lines: text.split(/\r?\n/),
      };
    }
    return { sourceRelativePath, read: () => (pending ??= load()) };
  }
  const sources = new Map<string, ReturnType<typeof resolve>>();
  return {
    resolve(sourcePath: string) {
      const source = sources.get(sourcePath) ?? resolve(sourcePath);
      sources.set(sourcePath, source);
      return source;
    },
    async isQuarantined(relativePath: string, sourcePath?: string) {
      records ??= readDailyFileProvenance(workspaceDir);
      const byPath = await records;
      const blocked = (name: string) =>
        byPath.get(name.replaceAll("\\", "/"))?.originClass === "untrusted";
      return (
        blocked(relativePath) ||
        (sourcePath !== undefined && blocked(path.relative(workspaceDir, sourcePath)))
      );
    },
    clear() {
      sources.clear();
      workspacePath = undefined;
      records = undefined;
    },
  };
}

export type RehydratedPromotionCandidate = PromotionSourceIdentity & {
  range: Pick<PromotionCandidate, "startLine" | "endLine" | "snippet">;
};

export type PreparedPromotionCandidate = {
  candidate: PromotionSourceCandidate;
  source: RehydratedPromotionCandidate | "quarantined" | "invalid-utf8" | "unavailable" | null;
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
  onUnreadableSource?: (sourcePath: string, error: string) => void,
  sourceReader = createPromotionSourceReader(workspaceDir),
): Promise<PreparedPromotionCandidate["source"]> {
  const sourcePaths = resolveShortTermSourcePathCandidates(workspaceDir, candidate.path);
  let skipped: "invalid-utf8" | "unavailable" | null = null;
  for (const sourcePath of sourcePaths) {
    let source: PromotionSourceFile;
    try {
      const file = await sourceReader.resolve(sourcePath);
      if (!file) {
        continue;
      }
      if (await sourceReader.isQuarantined(file.sourceRelativePath, sourcePath)) {
        return "quarantined";
      }
      source = await file.read();
    } catch (err) {
      const code = extractErrorCode(err);
      if (code === "ENOENT") {
        continue;
      }
      if (code === "ERR_INVALID_UTF8" && onUnreadableSource) {
        onUnreadableSource(sourcePath, formatErrorMessage(err));
        skipped ??= "invalid-utf8";
        continue;
      }
      if (onUnreadableSource && code && Object.hasOwn(constants.errno, code)) {
        onUnreadableSource(
          sourcePath,
          `Cannot read cached memory source ${sourcePath} (${code}). Check that the file is readable, then retry Dreaming.`,
        );
        skipped = "unavailable";
        continue;
      }
      throw err;
    }

    const relocated = relocateCandidateRange(source, candidate);
    if (!relocated) {
      continue;
    }
    return {
      ...source.identity,
      range: relocated,
    };
  }
  return skipped;
}
