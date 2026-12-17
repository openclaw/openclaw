import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";

export type FenceMarker = { length: number; marker: "`" | "~"; container: boolean; root?: boolean };
const STREAMING_CACHE_LIMIT = 8;

export type StreamingMarkdownSplit = {
  boundary: number;
  hasUnsafePrefixLine: boolean;
  tailRepairStart: number | null;
};

export type StreamingMarkdownCursor = {
  boundary: number;
  containerOffset: number | null;
  hasLinkReferenceDefinition: boolean;
  index: number;
  unsafePrefixLineOffset: number | null;
  lastLiteralOffset: number;
  lineMode: "fence" | "plain" | null;
  openFence: FenceMarker | null;
  mathCloser: "$$" | "\\]" | null;
  mathScanEnd: number;
};

type StreamingMarkdownState = {
  input?: { source: string; normalized: string };
  split?: {
    cursor: StreamingMarkdownCursor;
    markdown: string;
    rawTail: boolean;
    result: StreamingMarkdownSplit;
  };
  rendered?: {
    options: string;
    markdown: string;
    html: string;
    hasHtml: boolean;
    mathExpressions: number;
  };
};
const streamingCache = new Map<string, StreamingMarkdownState>();

export function streamingMarkdownStableHtml(streamKey?: string): string {
  return streamKey ? (streamingCache.get(streamKey)?.rendered?.html ?? "") : "";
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
