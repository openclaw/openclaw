import type { SessionActivitySummary } from "../../packages/gateway-protocol/src/schema/sessions-activity-summary.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  readSessionActivitySummary,
  sameSessionActivitySummaryBinding,
} from "../config/sessions/activity-summary.js";
import type { SessionTranscriptWatermark } from "../config/sessions/session-accessor.sqlite-transcript-watermark-read.js";
import { readSessionActorRowFacts } from "../config/sessions/session-actor-replica.js";
import type { SessionRowDatabaseFacts } from "../config/sessions/session-row-facts.types.js";
import { withSessionTranscriptReadSource } from "../config/sessions/session-transcript-read-source.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isCronSessionKey, isIncognitoSessionKey } from "../routing/session-key.js";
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
    compatible?: boolean | null;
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
  if (
    summary &&
    (params.compatible !== true || (watermark && summary.generation !== watermark.generation))
  ) {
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
  const summary = readSessionActivitySummary(params.entry);
  let facts: SessionRowDatabaseFacts | undefined;
  if (summary && params.entry && isActivitySummaryEligible(params.key, params.entry)) {
    facts = await withSessionTranscriptReadSource(
      {
        agentId: params.agentId,
        sessionKey: params.key,
        storePath: params.storePath,
        sessionId: params.entry.sessionId,
      },
      async ({ scope, owner }) => {
        const hot = readSessionActorRowFacts({ path: scope.storePath, sessionKey: params.key });
        const current =
          hot ??
          (await owner.readRowFacts({ env: scope.env, sessionKeys: [params.key] })).rows.find(
            (row) => row.sessionKey === params.key,
          );
        return current;
      },
      undefined,
      sessionStoreLane,
    );
  }
  const compatible = sameSessionActivitySummaryBinding(
    summary,
    readSessionActivitySummary(facts?.entry),
  )
    ? facts?.activitySummaryCompatible
    : undefined;
  return (
    projectSessionActivitySummary({
      ...params,
      watermark: facts?.activitySummaryWatermark,
      compatible,
    }) ?? { state: "unavailable" }
  );
}
