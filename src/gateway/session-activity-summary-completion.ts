import type { AgentRunTerminalReplyEvidence } from "../agents/agent-run-terminal-reply.types.js";
import type { CompactionAccountingFact } from "../agents/embedded-agent-runner/run/internal-params.js";
import type { RuntimeContextFragment } from "../agents/internal-runtime-context.js";
import {
  prepareSessionActivitySummary,
  type SessionActivitySummary,
  type SessionActivitySummaryPreparation,
} from "../config/sessions/activity-summary.js";
import type { SessionActorHotState } from "../config/sessions/session-actor-contract.js";

export type SessionActivitySummaryCompletion = {
  context: RuntimeContextFragment[];
  take(
    snapshot: SessionActorHotState | (() => Promise<SessionActorHotState>),
    terminalReply: AgentRunTerminalReplyEvidence | undefined,
    compactions?: readonly CompactionAccountingFact[],
    assertCurrent?: () => void,
  ): Promise<SessionActivitySummary | undefined>;
  committed(): void;
  release(): void;
};

export function beginActivitySummaryCompletion(
  params: SessionActivitySummaryPreparation & {
    context: RuntimeContextFragment[];
    onCommitted?: () => void;
  },
): SessionActivitySummaryCompletion {
  let closed = false;
  return {
    context: params.context,
    async take(snapshot, terminalReply, compactions, assertCurrent = params.assertCurrent) {
      if (closed) {
        return undefined;
      }
      closed = true;
      const admission = params.readInitialAdmission?.();
      if (terminalReply?.settlement) {
        if (!(await terminalReply.settlement)) {
          return undefined;
        }
        assertCurrent();
      }
      return prepareSessionActivitySummary({
        ...params,
        assertCurrent,
        readInitialAdmission: () => admission,
        snapshot: typeof snapshot === "function" ? await snapshot() : snapshot,
        activityRecap: terminalReply?.activityRecap,
        compactions,
      });
    },
    committed() {
      params.onCommitted?.();
    },
    release() {
      closed = true;
    },
  };
}
