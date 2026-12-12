import { createHash } from "node:crypto";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { getActiveAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { captureAgentRunTerminalPersistence } from "../../infra/agent-run-terminal-writes.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AccessProgramFallback } from "../../shared/access-program-notice.js";
import { formatInlineCodeSpan } from "../../shared/markdown-code.js";
import {
  MODEL_FALLBACK_NOTICE_KIND,
  type ModelFallbackNotice,
} from "../../shared/model-fallback-notice.js";
import { persistAccessProgramFallbackNotice } from "../access-program-notice.js";
import type { FailoverReason } from "../failover/signal.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../harness/transcript-visibility.js";
import type { EmbeddedAgentRunEntryParams } from "./run-entry.types.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const log = createSubsystemLogger("model-fallback");

function captureFallbackNoticeWrite(
  params: EmbeddedAgentRunEntryParams<EmbeddedAgentRunResult>,
  assertRunCurrent: () => void,
) {
  const { identity, preparedRunAdmission } = params;
  const sessionKey = identity.sessionKey?.trim();
  const sessionLifecycleRevision = identity.sessionLifecycleRevision;
  if (
    params.behavior.kind === "maintenance" ||
    !sessionKey ||
    !identity.sessionId ||
    sessionLifecycleRevision === undefined ||
    !identity.runId ||
    identity.runId.length > 4096 ||
    !preparedRunAdmission ||
    preparedRunAdmission.operationalRunInstance.runId !== identity.runId ||
    !getActiveAgentRunDelegatedAuthority(preparedRunAdmission.operationalRunInstance)
  ) {
    return undefined;
  }
  const { writeContext } = captureAgentRunTerminalPersistence(identity.runId);
  if (!writeContext) {
    return undefined;
  }
  const assertCurrent = composeSessionSourceAssertion(
    [preparedRunAdmission.assertSourceCurrent, writeContext.assertCurrent],
    (assertSource) => {
      assertRunCurrent();
      assertSource();
    },
  );
  return { identity, sessionKey, sessionLifecycleRevision, writeContext, assertCurrent };
}

export async function persistAccessProgramTranscriptNotice(
  params: EmbeddedAgentRunEntryParams<EmbeddedAgentRunResult>,
  notice: AccessProgramFallback & { provider: string; model: string },
  assertRunCurrent: () => void,
): Promise<boolean> {
  const owner = captureFallbackNoticeWrite(params, assertRunCurrent);
  if (!owner) {
    return false;
  }
  const { identity, sessionKey, sessionLifecycleRevision, writeContext, assertCurrent } = owner;
  assertCurrent();
  return writeContext.run(() =>
    persistAccessProgramFallbackNotice({
      scope: {
        agentId: identity.agentId,
        sessionId: identity.sessionId,
        sessionKey,
        storePath: resolveSessionStorePathCore(params.selection.cfg.session?.store, {
          agentId: identity.agentId,
        }),
        expectedWriterRunId: identity.runId,
        expectedOwner: {
          lifecycleRevision: sessionLifecycleRevision ?? undefined,
          activeWriterRunId: identity.runId,
        },
      },
      fallback: { previous: notice.previous, program: notice.program },
      noticeKey: `runtime:${notice.provider}/${notice.model}`,
      assertCurrent,
    }),
  );
}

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
  const { from: fromModel, to: toModel, backup, reason } = notice;
  if (
    !fromModel ||
    fromModel.length > 512 ||
    !toModel ||
    toModel.length > 512 ||
    (backup !== undefined && backup.length > 512)
  ) {
    return false;
  }
  const owner = captureFallbackNoticeWrite(params, assertRunCurrent);
  if (!owner) {
    return false;
  }
  const { identity, sessionKey, sessionLifecycleRevision, writeContext, assertCurrent } = owner;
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
        // Private completion replies are hidden by the turn projector; its operational
        // fallback notice must not become a visible orphan in the same parent session.
        ...(params.privateCompletion === true
          ? {
              beforeMessageWrite: ({ message }) =>
                projectAgentHarnessTranscriptMessageForDisplay({ hidden: true, message }),
            }
          : {}),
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
