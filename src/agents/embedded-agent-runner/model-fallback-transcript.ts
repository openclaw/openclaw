import { createHash } from "node:crypto";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { getActiveAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { captureAgentRunTerminalPersistence } from "../../infra/agent-run-terminal-writes.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { formatInlineCodeSpan } from "../../shared/markdown-code.js";
import {
  MODEL_FALLBACK_NOTICE_KIND,
  type ModelFallbackNotice,
} from "../../shared/model-fallback-notice.js";
import type { FailoverReason } from "../failover/signal.js";
import type { EmbeddedAgentRunEntryParams } from "./run-entry.types.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const log = createSubsystemLogger("model-fallback");

/** Record an operational fact through the existing run owner, never a provider input. */
export async function persistModelFallbackTranscriptNotice(
  params: EmbeddedAgentRunEntryParams<EmbeddedAgentRunResult>,
  notice: {
    from: string;
    to: string;
    backup?: string;
    reason?: FailoverReason;
    position: number;
    requestedFastMode?: ModelFallbackNotice["requestedFastMode"];
  },
  assertRunCurrent: () => void,
): Promise<boolean> {
  const { identity, preparedRunAdmission } = params;
  const sessionKey = identity.sessionKey?.trim();
  const sessionLifecycleRevision = identity.sessionLifecycleRevision;
  const { from: fromModel, to: toModel, backup, reason } = notice;
  if (
    params.behavior.kind === "maintenance" ||
    !sessionKey ||
    !identity.sessionId ||
    sessionLifecycleRevision === undefined ||
    !identity.runId ||
    identity.runId.length > 4096 ||
    !fromModel ||
    fromModel.length > 512 ||
    !toModel ||
    toModel.length > 512 ||
    (backup !== undefined && backup.length > 512) ||
    !preparedRunAdmission ||
    preparedRunAdmission.operationalRunInstance.runId !== identity.runId ||
    !getActiveAgentRunDelegatedAuthority(preparedRunAdmission.operationalRunInstance)
  ) {
    return false;
  }
  const { writeContext } = captureAgentRunTerminalPersistence(identity.runId);
  if (!writeContext) {
    return false;
  }
  const assertCurrent = composeSessionSourceAssertion(
    [preparedRunAdmission.assertSourceCurrent, writeContext.assertCurrent],
    (assertSource) => {
      assertRunCurrent();
      assertSource();
    },
  );
  try {
    assertCurrent();
    const { appendAssistantMessageToSessionTranscript } =
      await import("../../config/sessions/transcript.js");
    assertCurrent();
    const transition = createHash("sha256")
      .update(JSON.stringify([identity.runId, notice.position, fromModel, toModel, backup]))
      .digest("hex");
    const result = await writeContext.run(() =>
      appendAssistantMessageToSessionTranscript({
        agentId: identity.agentId,
        sessionKey,
        expectedSessionId: identity.sessionId,
        expectedLifecycleRevision: sessionLifecycleRevision,
        expectedWriterRunId: identity.runId,
        runId: identity.runId,
        config: params.selection.cfg,
        assertCurrent,
        idempotencyKey: `model-fallback:${transition}`,
        text: backup
          ? `This turn was routed back to ${formatInlineCodeSpan(toModel)} instead of using the configured backup ${formatInlineCodeSpan(backup)}.`
          : `Model switched from ${fromModel} to ${toModel}${reason ? ` (${reason})` : ""}.`,
        deliveryMirror: backup
          ? { kind: MODEL_FALLBACK_NOTICE_KIND, runId: identity.runId, phase: "retry" }
          : {
              kind: MODEL_FALLBACK_NOTICE_KIND,
              runId: identity.runId,
              fromModel,
              toModel,
              ...(notice.requestedFastMode !== undefined
                ? { requestedFastMode: notice.requestedFastMode }
                : {}),
              ...(reason ? { reason } : {}),
            },
      }),
    );
    if (result.ok) {
      return true;
    }
    if (result.code !== "session-rebound") {
      log.warn("Model fallback transcript notice was not persisted.");
    }
  } catch {
    // The fallback remains usable when storage fails or its original source closes.
    // Do not include raw provider diagnostics in this operational notice or warning.
    log.warn("Model fallback transcript notice was not persisted.");
  }
  return false;
}
