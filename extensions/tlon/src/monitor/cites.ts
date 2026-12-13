import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import {
  asNullableRecord as asRecord,
  readStringField,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { UrbitSSEClient } from "../urbit/sse-client.js";
import { extractMessageText } from "./utils.js";

const CITE_PATH_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

const CITE_PATH_NORMALIZATION_BASE = "https://tlon.invalid";
const CITATION_SCOPE_SKIP_LOG =
  "[tlon] Skipping cited post: citation is outside the configured citation scope";

class CitationScopeChangedError extends Error {}

function isSafeCitePathSegment(segment: string): boolean {
  if (segment === "." || segment === "..") {
    return false;
  }
  return CITE_PATH_SEGMENT_RE.test(segment);
}

function buildCitedPostScryPath(nest: string, postId: string): string | null {
  const nestSegments = nest.split("/");
  if (nestSegments.length !== 3 || !nestSegments.every(isSafeCitePathSegment)) {
    return null;
  }
  if (!isSafeCitePathSegment(postId)) {
    return null;
  }
  const scryPath = `/channels/v4/${nest}/posts/post/${postId}.json`;
  if (new URL(scryPath, CITE_PATH_NORMALIZATION_BASE).pathname !== scryPath) {
    return null;
  }
  return scryPath;
}

export function isCitedNestInScope(
  nest: string,
  scope: { effectiveAutoDiscoverChannels: boolean; explicitChannels: readonly string[] },
  crossChannel: boolean,
  sourceNest?: string,
): boolean {
  return (
    (crossChannel || nest === sourceNest) &&
    (scope.effectiveAutoDiscoverChannels || scope.explicitChannels.includes(nest))
  );
}

export async function resolveTlonCitations(
  content: unknown,
  canExpandNest: (nest: string) => boolean,
  api: Pick<UrbitSSEClient, "scry">,
  runtime: RuntimeEnv,
): Promise<string> {
  if (!Array.isArray(content)) {
    return "";
  }
  const resolved: string[] = [];
  for (const verse of content) {
    const block = asRecord(asRecord(verse)?.block);
    const chan = asRecord(asRecord(block?.cite)?.chan);
    const nest = readStringField(chan, "nest");
    const whereMatch = readStringField(chan, "where")?.match(/\/msg\/(~[a-z-]+)\/(.+)/);
    const postId = whereMatch?.[2];
    if (!nest || !postId) {
      continue;
    }
    if (!canExpandNest(nest)) {
      runtime.log?.(CITATION_SCOPE_SKIP_LOG);
      continue;
    }
    const scryPath = buildCitedPostScryPath(nest, postId);
    if (!scryPath) {
      runtime.log?.("[tlon] Skipping cited post: citation does not name a channel post");
      continue;
    }
    try {
      runtime.log?.(`[tlon] Fetching cited post: ${scryPath}`);
      const data = asRecord(
        await api.scry(scryPath, () => {
          if (!canExpandNest(nest)) {
            throw new CitationScopeChangedError();
          }
        }),
      );
      if (!canExpandNest(nest)) {
        runtime.log?.(CITATION_SCOPE_SKIP_LOG);
        continue;
      }
      const essay = asRecord(data?.essay);
      const text = essay?.content ? extractMessageText(essay.content) : "";
      if (text) {
        resolved.push(`> ${whereMatch?.[1] || "unknown"} wrote: ${text}`);
      }
    } catch (err) {
      if (err instanceof CitationScopeChangedError) {
        runtime.log?.(CITATION_SCOPE_SKIP_LOG);
        continue;
      }
      runtime.log?.(`[tlon] Failed to fetch cited post: ${String(err)}`);
    }
  }
  return resolved.length > 0 ? `${resolved.join("\n")}\n\n` : "";
}
