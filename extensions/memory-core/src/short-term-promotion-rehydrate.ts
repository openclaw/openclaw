import {
  isDreamingFenceMarkerLine,
  lineRangeOverlapsDreamingFence,
} from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { readWorkspaceText } from "./memory-workspace-files.js";
import { resolveShortTermSourcePathCandidates } from "./short-term-promotion-record.js";
import type { PromotionCandidate } from "./short-term-promotion-types.js";
import {
  isGenericDailyHeading,
  normalizeSnippet,
  SHORT_TERM_BASENAME_RE,
} from "./short-term-promotion-utils.js";

const PROMOTION_LIST_MARKER_RE = /^(?:\d+\.\s+|[-*+]\s+)/;
const MANAGED_DREAMING_HEADINGS = new Set(["light sleep", "rem sleep"]);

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
    if (isDreamingFenceMarkerLine(line)) {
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
  candidate: PromotionCandidate,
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

type PromotionCandidateResolution =
  | { status: "ok"; candidate: PromotionCandidate }
  | { status: "fenced" }
  | { status: "missing" };

async function resolvePromotionCandidate(
  workspaceDir: string,
  candidate: PromotionCandidate,
  readSource: (sourcePath: string) => Promise<string | null>,
  fenceOnly = false,
): Promise<PromotionCandidateResolution> {
  let fenced = false;
  for (const sourcePath of resolveShortTermSourcePathCandidates(workspaceDir, candidate.path)) {
    const rawSource = await readSource(sourcePath);
    if (rawSource === null || (fenceOnly && !/openclaw:dreaming:/i.test(rawSource))) {
      continue;
    }
    const lines = rawSource.split(/\r?\n/);
    const relocated = relocateCandidateRange(lines, candidate);
    if (!relocated) {
      continue;
    }
    // Managed dreaming blocks in daily memory files are scratchwork, not durable
    // content. If rehydration lands inside an openclaw:dreaming fence (for example
    // because file edits shifted lines between ranking and apply), refuse the
    // candidate so dream artifacts cannot be promoted into MEMORY.md.
    if (lineRangeOverlapsDreamingFence(lines, relocated.startLine, relocated.endLine)) {
      fenced = true;
      continue;
    }
    return {
      status: "ok",
      candidate: {
        ...candidate,
        startLine: relocated.startLine,
        endLine: relocated.endLine,
        snippet: relocated.snippet,
      },
    };
  }
  return { status: fenced ? "fenced" : "missing" };
}

export async function rehydratePromotionCandidate(
  workspaceDir: string,
  candidate: PromotionCandidate,
): Promise<PromotionCandidate | null> {
  const resolved = await resolvePromotionCandidate(workspaceDir, candidate, async (sourcePath) => {
    try {
      return await readWorkspaceText(workspaceDir, sourcePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  });
  return resolved.status === "ok" ? resolved.candidate : null;
}

/**
 * Ranking-side fence check, sharing rehydration's relocation so preview and
 * apply cannot disagree. A snippet staged before fences were excluded from
 * indexing can sit entirely inside a fence with neither marker in its text,
 * so the snippet filters cannot see it; only the live note can. Candidates
 * whose source is missing or unreadable are not proven fenced and stay
 * ranked, exactly as before. Source reads are cached per check, and notes
 * without a fence marker skip relocation entirely.
 */
export function createFencedPromotionCandidateCheck(
  workspaceDir: string,
): (candidate: PromotionCandidate) => Promise<boolean> {
  const sources = new Map<string, Promise<string | null>>();
  const readSource = (sourcePath: string) => {
    let pending = sources.get(sourcePath);
    if (!pending) {
      pending = readWorkspaceText(workspaceDir, sourcePath).catch(() => null);
      sources.set(sourcePath, pending);
    }
    return pending;
  };
  return async (candidate) =>
    (await resolvePromotionCandidate(workspaceDir, candidate, readSource, true)).status ===
    "fenced";
}
