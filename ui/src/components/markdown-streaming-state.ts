import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";
import type { MarkdownColorContext } from "./markdown-render-options.ts";

export type FenceMarker = { length: number; marker: "`" | "~"; container: boolean };
const STREAMING_CACHE_LIMIT = 8;

export type StreamingMarkdownSplit = {
  /** End of the stable prefix, outside unfinished block containers. */
  boundary: number;
  /** Absolute offset where remend may start, or null while a fence remains open. */
  tailRepairStart: number | null;
};

export type StreamingMarkdownCursor = {
  boundary: number;
  containerOffset: number | null;
  hasLinkReferenceDefinition: boolean;
  index: number;
  lastLiteralOffset: number;
  lineMode: "fence" | "plain" | null;
  openFence: FenceMarker | null;
};

export type RenderedMarkdownPrefix = {
  options: string;
  candidate: string;
  markdown: string;
  html: string;
  hasHtml: boolean;
  colorContext?: MarkdownColorContext;
};

type StreamingMarkdownState = {
  input?: { source: string; normalized: string };
  split?: {
    cursor: StreamingMarkdownCursor;
    markdown: string;
    rawTail: boolean;
    result: StreamingMarkdownSplit;
  };
  rendered?: RenderedMarkdownPrefix;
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
