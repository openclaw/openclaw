import type { SessionActivitySummary } from "../../packages/gateway-protocol/src/schema/sessions-activity-summary.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  readSessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import type { SessionTranscriptWatermark } from "../config/sessions/session-accessor.sqlite-transcript-watermark-read.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isCronSessionKey, isIncognitoSessionKey } from "../routing/session-key.js";
import { readActivitySummarySourceFacts } from "./session-activity-summary-source.js";
import { readSessionListSelectionFacts } from "./session-list-target.js";

export type ActivitySummaryTarget = { key: string; agentId: string };

export function isActivitySummaryEligible(key: string, entry: SessionEntry): boolean {
  return (
    Boolean(entry.sessionId) &&
    !entry.initializationPending &&
    !entry.incognito &&
    !entry.heartbeatIsolatedBaseSessionKey &&
    !isCronSessionKey(key) &&
    !isIncognitoSessionKey(key) &&
    !readSessionListSelectionFacts(key, entry).isSubagent
  );
}

export function projectSessionActivitySummary(
  params: ActivitySummaryTarget & {
    entry: SessionEntry | undefined;
    watermark?: SessionTranscriptWatermark;
    cfg?: OpenClawConfig;
    enabled?: boolean;
  },
): SessionActivitySummary | undefined {
  const { entry, watermark } = params;
  if (!entry) {
    return undefined;
  }
  if (!isActivitySummaryEligible(params.key, entry)) {
    return { state: "unavailable" };
  }
  const summary = readSessionActivitySummary(entry);
  if (summary && watermark && summary.generation !== watermark.generation) {
    return { state: "unavailable" };
  }
  const fresh =
    summary &&
    summary.formatRevision === ACTIVITY_SUMMARY_FORMAT_REVISION &&
    summary.coveredMessages === summary.totalMessages &&
    watermark?.generation === summary.generation &&
    watermark.maxSeq === summary.maxSeq;
  return {
    ...(summary?.text ? { text: summary.text, updatedAt: summary.updatedAt } : {}),
    state: fresh ? "current" : summary?.text ? "stale" : "unavailable",
  };
}

export async function prepareSessionActivitySummaryView(
  params: Parameters<typeof projectSessionActivitySummary>[0] & {
    storePath: string;
  },
): Promise<SessionActivitySummary> {
  const previous = readSessionActivitySummary(params.entry);
  const source =
    params.entry && previous
      ? await readActivitySummarySourceFacts({
          scope: {
            storePath: params.storePath,
            agentId: params.agentId,
            sessionKey: params.key,
            sessionId: params.entry.sessionId,
          },
          previous,
          assertCurrent() {},
        })
      : undefined;
  if (previous && !source?.previous) {
    return { state: "unavailable" };
  }
  return (
    projectSessionActivitySummary({ ...params, watermark: source?.watermark }) ?? {
      state: "unavailable",
    }
  );
}
