import type { SessionActivitySummary as ActivitySummaryView } from "../../packages/gateway-protocol/src/schema/sessions-activity-summary.js";
import {
  beginActivitySummaryCompletion,
  type SessionActivitySummaryCompletion,
} from "../config/sessions/activity-summary-completion.js";
import { readSessionActivitySummary } from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionActorTranscriptStateFromReplica } from "../config/sessions/session-actor-replica.js";
import { withSessionActor } from "../config/sessions/session-actor-scope.js";
import type { TranscriptTurnAdmission } from "../config/sessions/transcript-entry-anchor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logVerbose } from "../globals.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { buildActivityRecapContext } from "./session-activity-summary-prompt.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";
import {
  isActivitySummaryEligible,
  prepareSessionActivitySummaryView,
  type ActivitySummaryTarget,
} from "./session-activity-summary-state.js";

export type SessionActivitySummaryService = {
  beginCompletion(
    target: { key: string; agentId?: string; storePath: string },
    entry: SessionEntry | undefined,
    assertCurrent: () => void,
    readInitialAdmission?: () => TranscriptTurnAdmission | undefined,
  ): Promise<SessionActivitySummaryCompletion | undefined>;
  ensure(target: ActivitySummaryTarget, entry?: SessionEntry): Promise<ActivitySummaryView>;
};

export function createSessionActivitySummaries(deps: {
  getConfig: () => OpenClawConfig;
  onChanged?: (target: ActivitySummaryTarget & { storePath: string }) => void;
}): SessionActivitySummaryService {
  return {
    async beginCompletion(target, entry, assertCurrent, readInitialAdmission) {
      if (
        !entry ||
        !isActivitySummaryEligible(target.key, { ...entry, initializationPending: undefined })
      ) {
        return undefined;
      }
      try {
        const previous = readSessionActivitySummary(entry);
        const source = previous
          ? await readActivitySummarySource({
              scope: {
                agentId: target.agentId,
                storePath: target.storePath,
                sessionKey: target.key,
                sessionId: entry.sessionId,
              },
              previous,
              assertCurrent,
            })
          : undefined;
        if (previous && !source) {
          return undefined;
        }
        const snapshot = source
          ? undefined
          : (readSessionActorTranscriptStateFromReplica({
              path: target.storePath,
              sessionKey: target.key,
              sessionId: entry.sessionId,
            }) ??
            (await withSessionActor(
              { agentId: target.agentId, storePath: target.storePath, sessionKey: target.key },
              { assertCurrent, assertReadable: assertCurrent },
              async (actor) => {
                const authority = { assertCurrent, authorize: assertCurrent };
                return actor.snapshot(authority) ?? (await actor.read(authority));
              },
            )));
        if (!source && !snapshot) {
          return undefined;
        }
        return beginActivitySummaryCompletion({
          agentId: target.agentId,
          entry,
          generation: source
            ? source.watermark.generation
            : snapshot!.transcript.watermark.generation,
          totalMessages:
            source?.snapshot.totalMessages ??
            snapshot!.transcript.projection?.state?.activeMessageCount ??
            0,
          leafEntryId:
            source?.snapshot.activeLeafEntryId ??
            snapshot?.transcript.projection?.state?.leafEventId ??
            null,
          assertCurrent,
          storePath: target.storePath,
          sessionKey: target.key,
          omittedContent: source?.omitted ?? false,
          previous: source?.previous,
          readInitialAdmission,
          initialTranscriptPath:
            snapshot?.target.database.kind === "file"
              ? snapshot.target.database.nativeLocation
              : undefined,
          context: buildActivityRecapContext(source?.previous?.text),
          onCommitted: () => {
            const agentId = target.agentId ?? parseAgentSessionKey(target.key)?.agentId;
            if (agentId) {
              deps.onChanged?.({ ...target, agentId });
            }
          },
        });
      } catch (error) {
        assertCurrent();
        logVerbose(`Activity recap context unavailable: ${String(error)}`);
        return undefined;
      }
    },
    async ensure(target, entry) {
      const cfg = deps.getConfig();
      const summary = await prepareSessionActivitySummaryView({
        ...target,
        entry,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: target.agentId }),
      });
      return { ...summary, canEnsure: false };
    },
  };
}
