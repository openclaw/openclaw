import { createHash } from "node:crypto";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getActiveAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { captureAgentRunTerminalPersistence } from "../../infra/agent-run-terminal-writes.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AccessProgramFallback } from "../../shared/access-program-notice.js";
import { formatUltrafastFallbackNotice, type UltrafastFallback } from "../../shared/fast-mode.js";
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

export async function persistModelFallbackTranscriptNotice(
  params: EmbeddedAgentRunEntryParams<EmbeddedAgentRunResult>,
  notice: {
    from: string;
    to: string;
    backup?: string;
    /** The turn returned from a recorded backup to the selected model. */
    restored?: boolean;
    reason?: FailoverReason;
    reasonLabel?: string;
    position: number;
    requestedFastMode?: ModelFallbackNotice["requestedFastMode"];
    ultrafastFallback?: UltrafastFallback;
  },
  assertRunCurrent: () => void,
): Promise<boolean> {
  const { from: fromModel, to: toModel, backup, reason, ultrafastFallback } = notice;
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
      .update(
        JSON.stringify([
          identity.runId,
          notice.position,
          fromModel,
          toModel,
          backup,
          ...(ultrafastFallback ? [ultrafastFallback] : []),
        ]),
      )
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
        // model-switch notice must not become a visible orphan in the same parent session.
        // Speed notices are owned by recordUltrafastFallbackNotice, which persists a
        // model/speed pair first and relies on this notice staying visible; hiding it here
        // would suppress the only notice for that transition.
        ...(params.privateCompletion === true && !ultrafastFallback
          ? {
              beforeMessageWrite: ({ message }) =>
                projectAgentHarnessTranscriptMessageForDisplay({ hidden: true, message }),
            }
          : {}),
        text: ultrafastFallback
          ? formatUltrafastFallbackNotice(ultrafastFallback, toModel)
          : notice.restored
            ? `Selected model ${toModel} restored (was ${fromModel}).`
            : backup
              ? `This turn was routed back to ${formatInlineCodeSpan(toModel)} instead of using the configured backup ${formatInlineCodeSpan(backup)}.`
              : `Model switched from ${fromModel} to ${toModel}${reason ? ` (${notice.reasonLabel ?? reason})` : ""}.`,
        deliveryMirror:
          ultrafastFallback || backup
            ? {
                kind: MODEL_FALLBACK_NOTICE_KIND,
                runId: identity.runId,
                phase: ultrafastFallback ? "speed" : "retry",
              }
            : {
                kind: MODEL_FALLBACK_NOTICE_KIND,
                runId: identity.runId,
                ...(notice.restored ? { phase: "restored" as const } : {}),
                fromModel,
                toModel,
                ...(notice.requestedFastMode !== undefined
                  ? { requestedFastMode: notice.requestedFastMode }
                  : {}),
                ...(reason && !notice.restored ? { reason: notice.reasonLabel ?? reason } : {}),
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
    log.warn("Model fallback transcript notice was not persisted.");
  }
  return false;
}

export async function recordUltrafastFallbackNotice(
  params: EmbeddedAgentRunEntryParams<EmbeddedAgentRunResult>,
  notice: SessionEntry["ultrafastFallbackNotice"],
  assertRunCurrent: () => void,
): Promise<"transcript" | "live" | undefined> {
  const { identity } = params;
  const sessionKey = identity.sessionKey?.trim();
  let changed: boolean | undefined;
  if (sessionKey && params.behavior.kind !== "maintenance") {
    try {
      await patchSessionEntryCore(
        {
          agentId: identity.agentId,
          sessionKey,
          storePath: resolveSessionStorePathCore(params.selection.cfg.session?.store, {
            agentId: identity.agentId,
          }),
        },
        (entry) => {
          const previous = entry.ultrafastFallbackNotice;
          changed = previous?.model !== notice?.model || previous?.speed !== notice?.speed;
          if (!changed) {
            return null;
          }
          const next = { ...entry, ultrafastFallbackNotice: notice };
          if (!notice) {
            delete next.ultrafastFallbackNotice;
          }
          return next;
        },
        { replaceEntry: true },
      );
    } catch {
      log.warn("Ultrafast fallback notice state was not persisted.");
    }
  }
  if (!notice || changed === false) {
    return undefined;
  }
  return (await persistModelFallbackTranscriptNotice(
    params,
    { from: notice.model, to: notice.model, position: 0, ultrafastFallback: notice.speed },
    assertRunCurrent,
  ))
    ? "transcript"
    : "live";
}
