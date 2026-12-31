import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";

export type FenceMarker = {
  length: number;
  marker: "`" | "~";
  container: boolean;
  /** Only a fence that may sit inside a list can close at a tab; elsewhere a tab is literal code. */
  tabCloses: boolean;
  /** Offset of a column-zero opener, or null when the opener is indented, nested, or literal. */
  start: number | null;
};
const STREAMING_CACHE_LIMIT = 8;

export type StreamingMarkdownSplit = {
  boundary: number;
  tailRepairStart: number | null;
  openFenceStart: number | null;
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
};

export type StreamingMarkdownTable = {
  options: string;
  initialMath: number;
  math: number;
  markdown: string;
  header: string;
  prefix: string;
  suffix: string;
  direct: boolean;
  version: symbol;
  cells: number;
};

export type StreamingMarkdownFence = {
  options: string;
  start: number;
  markdown: string;
  version: symbol;
};

type StreamingMarkdownState = {
  table?: StreamingMarkdownTable;
  fence?: StreamingMarkdownFence;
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
