import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { applySessionEntryOperation } from "./session-accessor.sqlite-entry.js";
import {
  findPendingShellRun,
  ownsPendingShellCall,
  type PendingSessionShellCalls,
} from "./session-restart-resume-scope.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
} from "./session-source-authority.js";
import type { DeferredShellOutcome } from "./transcript-shell-receipt.js";
import { shellCallReceipt } from "./transcript-shell-receipt.js";
import type { SessionTranscriptWriteTarget } from "./transcript-write-context-store.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptInitialWriter,
  getOwnedSessionTranscriptWriterFence,
} from "./transcript-write-context.js";

type SessionRequest = {
  target: SessionTranscriptWriteTarget & {
    sessionId: string;
    agentId: string;
    sessionKey: string;
    storePath: string;
  };
  fallbackFence?: SessionTranscriptWriteTarget;
  runId: string;
};

function captureRequestFence({ target, fallbackFence }: SessionRequest) {
  const owner = { sessionKey: target.sessionKey, sessionTarget: target };
  const initial = getOwnedSessionTranscriptInitialWriter(owner);
  const captured = getOwnedSessionTranscriptWriterFence(owner) ?? fallbackFence;
  return () => (initial ? initial.committedFence : captured);
}

export function captureSessionBackgroundWriter(request: SessionRequest) {
  const { target, runId } = request;
  const readFence = captureRequestFence(request);
  const assertCurrent = captureOwnedTranscriptWriteAssertion(target);
  return async (background: boolean, replyToId?: string) => {
    const fence = readFence();
    const writer = fence?.expectedWriterRunId;
    if (!writer) {
      throw new Error("The request no longer owns this chat.");
    }
    const expected = {
      sessionId: target.sessionId,
      lifecycleRevision: fence.expectedLifecycleRevision,
      activeWriterRunId: writer,
    };
    const saved = await applySessionEntryOperation(
      target,
      { kind: "shell-call", runId, background, replyToId, expected },
      {
        ...sessionEntryCommitGuardOptions(assertCurrent),
        preserveActivity: true,
        skipMaintenance: true,
        requireWriteSuccess: true,
      },
    );
    const run = findPendingShellRun(saved?.pendingShellCalls, runId);
    if (
      saved?.sessionId !== expected.sessionId ||
      saved.lifecycleRevision !== expected.lifecycleRevision ||
      saved.activeWriterRunId !== writer ||
      Boolean(run?.background) !== background
    ) {
      throw new Error(
        "Couldn’t move the request to the background. Queue your message or wait for the reply.",
      );
    }
  };
}

export async function admitSessionShellCall(
  params: SessionRequest & {
    assertBackgroundOwner?: () => void;
    replyToId?: string;
    callId: string;
    captureNotice: () => Promise<PendingSessionShellCalls["notice"]>;
  },
) {
  const { target, runId, callId, captureNotice } = params;
  const fence = captureRequestFence(params)();
  const writer = fence?.expectedWriterRunId;
  if (!writer) {
    throw new Error(
      "The shell command was not started because its session writer could not be verified.",
    );
  }
  const receipt = shellCallReceipt(runId, callId);
  const transcript = captureOwnedTranscriptWriteAssertion(target);
  const assertCurrent = params.assertBackgroundOwner
    ? composeSessionSourceAssertion([transcript, params.assertBackgroundOwner])
    : transcript;
  assertCurrent();
  if (params.assertBackgroundOwner && writer !== runId) {
    throw new Error("The background request no longer owns this shell command.");
  }
  const expected = {
    sessionId: target.sessionId,
    lifecycleRevision: fence.expectedLifecycleRevision,
    ...(params.assertBackgroundOwner ? {} : { activeWriterRunId: writer }),
  };
  const row = await applySessionEntryOperation(
    target,
    {
      kind: "shell-call",
      runId,
      background: params.assertBackgroundOwner ? true : undefined,
      replyToId: params.replyToId,
      call: { callId, key: receipt.key },
      notice: await captureNotice(),
      expected,
    },
    {
      ...sessionEntryCommitGuardOptions(assertCurrent),
      preserveActivity: true,
      skipMaintenance: true,
      requireWriteSuccess: true,
    },
  );
  assertCurrent();
  if (
    row?.sessionId !== expected.sessionId ||
    row.lifecycleRevision !== expected.lifecycleRevision ||
    (!params.assertBackgroundOwner && row.activeWriterRunId !== writer) ||
    !ownsPendingShellCall(row.pendingShellCalls, receipt)
  ) {
    throw new Error(
      "The shell command was not started because its restart receipt could not be saved.",
    );
  }
  let observationKey: string | undefined;
  return {
    ...receipt,
    recordDeferredOutcome: async (
      outcome: DeferredShellOutcome,
      options?: { requireAdmittingWriter: true; noticeStored?: boolean },
    ) => {
      try {
        const { persistSessionTranscriptTurn } = await import("./session-accessor.js");
        observationKey ??= `${receipt.key}/${randomUUID()}`;
        await persistSessionTranscriptTurn(target, {
          runId,
          expectedSessionId: target.sessionId,
          expectedLifecycleRevision: expected.lifecycleRevision ?? null,
          expectedWriterRunId: options?.requireAdmittingWriter ? writer : undefined,
          expectedSessionState: { pendingShellCall: { runId, key: receipt.key } },
          touchSessionEntry: false,
          updateMode: "none",
          messages: [
            {
              message: {
                role: "custom",
                customType: "openclaw:shell-approval-outcome",
                display: false,
                ...(options?.noticeStored ? { excludeFromContext: true } : {}),
                content:
                  outcome.kind === "exited"
                    ? `The shell command exited with code ${outcome.exitCode}.`
                    : "The shell command did not start.",
                details: { toolCallId: callId, ...outcome },
                timestamp: Date.now(),
                idempotencyKey: observationKey,
              },
            },
          ],
        });
      } catch (error) {
        createSubsystemLogger("agents/exec-approval").warn(
          `Could not record the deferred shell outcome: ${String(error)}`,
        );
      }
    },
  };
}
