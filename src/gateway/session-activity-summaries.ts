import type { SessionActivitySummary as ActivitySummaryView } from "../../packages/gateway-protocol/src/schema/sessions-activity-summary.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  readCurrentSessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { withSessionActor } from "../config/sessions/session-actor-scope.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { TranscriptTurnAdmission } from "../config/sessions/transcript-entry-anchor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logVerbose } from "../globals.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  beginActivitySummaryCompletion,
  type SessionActivitySummaryCompletion,
} from "./session-activity-summary-completion.js";
import { buildActivityRecapContext } from "./session-activity-summary-prompt.js";
import { readActivitySummarySourceFacts } from "./session-activity-summary-source.js";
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
        const scope = {
          agentId: target.agentId,
          storePath: target.storePath,
          sessionKey: target.key,
        };
        const snapshot = await withSessionActor(
          scope,
          { assertCurrent, assertReadable: assertCurrent },
          async (actor) => {
            const authority = { assertCurrent, authorize: assertCurrent };
            return actor.snapshot(authority) ?? (await actor.read(authority));
          },
        );
        if (!snapshot) {
          return undefined;
        }
        let previous = await readCurrentSessionActivitySummary(
          { ...scope, assertCurrent },
          snapshot,
        );
        if (
          previous?.omittedContent &&
          previous.formatRevision !== ACTIVITY_SUMMARY_FORMAT_REVISION
        ) {
          const legacy = await readActivitySummarySourceFacts({
            scope: { ...scope, sessionId: entry.sessionId },
            previous,
            assertCurrent,
          });
          previous = legacy?.previous && { ...legacy.previous, omittedContent: legacy.omitted };
        }
        return beginActivitySummaryCompletion({
          ...scope,
          assertCurrent,
          source: {
            generation: snapshot.transcript.watermark.generation,
            leafEntryId: snapshot.transcript.projection?.state?.leafEventId ?? null,
          },
          previous,
          readInitialAdmission,
          context: buildActivityRecapContext(previous?.text),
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
    async ensure(target) {
      const cfg = deps.getConfig();
      const storePath = resolveSessionStorePathCore(cfg.session?.store, {
        agentId: target.agentId,
      });
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId: target.agentId,
        storePath,
        sessionKey: target.key,
        readConsistency: "latest",
      });
      return prepareSessionActivitySummaryView({ ...target, entry, storePath });
    },
  };
}
