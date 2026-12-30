import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";

export type FenceMarker = { length: number; marker: "`" | "~"; container: boolean };
const STREAMING_CACHE_LIMIT = 8;

export type StreamingMarkdownLinkReferenceCandidate = {
  labelLength: number;
};

export type StreamingMarkdownSplit = {
  boundary: number;
  tailRepairStart: number | null;
  requiresWholeReplyParse: boolean;
};

export type StreamingMarkdownCursor = {
  boundary: number;
  containerOffset: number | null;
  hasLinkReferenceDefinition: boolean;
  index: number;
  lastLiteralOffset: number;
  lineMode: "fence" | "plain" | null;
  openFence: FenceMarker | null;
  mathCloser: "$$" | "\\]" | null;
  mathScanEnd: number;
  pendingLinkReference: StreamingMarkdownLinkReferenceCandidate | null;
};

export type StreamingMarkdownSegment = { markdown: string; parseLimit: number; stable: boolean };

type StreamingMarkdownRender = {
  options: string;
  markdown: string;
  html: string;
  mathExpressions: number;
};

export type StreamingMarkdownState = {
  input?: { source: string; normalized: string };
  split?: {
    cursor: StreamingMarkdownCursor;
    markdown: string;
    rawTail: boolean;
    result: StreamingMarkdownSplit;
  };
  built?: StreamingMarkdownRender & { highlighted?: boolean };
  rendered?: StreamingMarkdownRender;
  display?: (source: string) => readonly StreamingMarkdownSegment[];
};
const streamingCache = new Map<string, StreamingMarkdownState>();

export function streamingMarkdownStableHtml(streamKey?: string): string {
  return streamKey ? (streamingCache.get(streamKey)?.rendered?.html ?? "") : "";
}

export function streamingMarkdownDisplay(
  streamKey: string,
  source: string,
): readonly StreamingMarkdownSegment[] | undefined {
  return streamingCache.get(streamKey)?.display?.(source);
}

export function streamingMarkdownState(streamKey?: string): StreamingMarkdownState | undefined {
  if (!streamKey) {
    return undefined;
  }
  const state = streamingCache.get(streamKey) ?? {};
  streamingCache.delete(streamKey);
  streamingCache.set(streamKey, state);
  pruneMapToMaxSize(streamingCache, STREAMING_CACHE_LIMIT);
  return state;
}
