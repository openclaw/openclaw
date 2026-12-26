import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../config/config.js";
import {
  publishTranscriptUpdate,
  readActiveTranscriptEntryAnchor,
  resolveSessionTranscriptDatabasePath,
  type SessionTranscriptRuntimeTarget,
} from "../config/sessions/session-accessor.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../config/sessions/session-entry-current-check.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { sessionMatchesExpectedTranscriptTurn } from "../config/sessions/session-transcript-turn-state.js";
import {
  sameExactTranscriptEntryAnchor,
  snapshotTranscriptTurnAdmission,
} from "../config/sessions/transcript-entry-anchor.js";
import { getOwnedSessionTranscriptWriterFence } from "../config/sessions/transcript-write-context.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import {
  getUserTurnTranscriptAdmissionOwner,
  type RewriteAdmittedUserTurn,
} from "./user-turn-transcript-admission.js";
import { prepareUserTurnTranscriptAnnotation } from "./user-turn-transcript-annotation-message.js";
import {
  prepareModelPromptProjection,
  readModelPromptProjection,
} from "./user-turn-transcript.message.js";
import type {
  UserTurnTranscriptAnnotation,
  UserTurnTranscriptRecorder,
} from "./user-turn-transcript.types.js";

export function bindUserTurnTranscriptAnnotation(params: {
  recorder: UserTurnTranscriptRecorder;
  target: SessionTranscriptRuntimeTarget & {
    expectedLifecycleRevision?: string;
    expectedWriterRunId?: string;
  };
  runId: string;
  config?: OpenClawConfig;
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
}): ((annotation: UserTurnTranscriptAnnotation) => Promise<void>) | undefined {
  const owner = getUserTurnTranscriptAdmissionOwner(params.recorder);
  const receipt = owner?.receipt();
  const message = owner?.message();
  if (
    !owner ||
    !receipt ||
    !message ||
    owner.blocked() ||
    (message.excludeFromContext === true &&
      (owner.sentToProvider() || !message["__openclaw"]?.chatSendRuntime?.recordingRevision))
  ) {
    return undefined;
  }
  let admission = snapshotTranscriptTurnAdmission(receipt);
  let admittedMessage = structuredClone(message);
  const target = { ...params.target };
  const fence = getOwnedSessionTranscriptWriterFence({ sessionTarget: target });
  if (
    target.sessionId !== admission.sessionId ||
    target.sessionKey !== admission.sessionKey ||
    target.agentId !== admission.agentId ||
    !isSameOpenClawAgentDatabasePath(
      resolveSessionTranscriptDatabasePath(target),
      admission.storePath,
    )
  ) {
    return undefined;
  }
  const assertLive = () => {
    params.assertCurrent();
    const currentAdmission = owner.receipt();
    const currentMessage = owner.message();
    const projection = readModelPromptProjection(currentMessage);
    if (
      currentAdmission &&
      currentMessage &&
      projection !== undefined &&
      readModelPromptProjection(admittedMessage) === undefined &&
      isDeepStrictEqual(currentAdmission, {
        ...admission,
        generation: currentAdmission.generation,
      }) &&
      isDeepStrictEqual(currentMessage, prepareModelPromptProjection(admittedMessage, projection))
    ) {
      admission = snapshotTranscriptTurnAdmission(currentAdmission);
      admittedMessage = structuredClone(currentMessage);
    }
    if (
      params.abortSignal?.aborted ||
      owner.blocked() ||
      !isDeepStrictEqual(owner.receipt(), admission) ||
      !isDeepStrictEqual(owner.message(), admittedMessage) ||
      admittedMessage["__openclaw"]?.steerTargetRunId !== undefined
    ) {
      throw new Error("current user admission is no longer available for native annotation");
    }
  };
  const rewrite: RewriteAdmittedUserTurn = async (prepare, assertCurrent) => {
    const assertWritable = () => {
      assertCurrent?.();
      assertLive();
    };
    assertWritable();
    const entryAuthority = await captureSessionEntryCurrentCheckAsyncInternal({
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      storePath: target.storePath,
      fields: ["sessionId", "lifecycleRevision", "activeWriterRunId"],
      errorMessage: "current user admission is no longer available for native annotation",
    });
    try {
      const selected = entryAuthority.entry;
      if (
        !selected ||
        selected.sessionId !== admission.sessionId ||
        (selected.activeWriterRunId !== undefined && selected.activeWriterRunId !== params.runId)
      ) {
        throw new Error("current user admission is no longer available for native annotation");
      }
      const expectedLifecycleRevision =
        target.expectedLifecycleRevision ??
        fence?.expectedLifecycleRevision ??
        selected.lifecycleRevision ??
        null;
      const expectedWriterRunId = target.expectedWriterRunId ?? fence?.expectedWriterRunId;
      if (
        !sessionMatchesExpectedTranscriptTurn(
          { entry: selected },
          {
            expectedSessionId: admission.sessionId,
            expectedLifecycleRevision,
            expectedWriterRunId,
          },
        ) ||
        (fence?.expectedWriterRunId !== undefined &&
          selected.activeWriterRunId !== fence.expectedWriterRunId) ||
        (fence?.expectedLifecycleRevision !== undefined &&
          selected.lifecycleRevision !== fence.expectedLifecycleRevision)
      ) {
        throw new Error("current user admission is no longer available for native annotation");
      }
      const assertNativeCurrent = () => {
        assertWritable();
        entryAuthority.source();
        const { logicalTurnId: _logicalTurnId, role: _role, ...anchor } = admission;
        if (!sameExactTranscriptEntryAnchor(readActiveTranscriptEntryAnchor(admission), anchor)) {
          throw new Error("current user admission is no longer available for native annotation");
        }
      };
      let verified = false;
      const { logicalTurnId: _logicalTurnId, role: _role, ...anchor } = admission;
      const rewritten = await rewritePreparedTranscriptMessageAtAnchor(
        anchor,
        (current) => {
          assertWritable();
          if (!isDeepStrictEqual(current, admittedMessage)) {
            throw new Error("native prompt annotation cannot replace an edited admission");
          }
          verified = true;
          return prepare(admittedMessage);
        },
        {
          active: "exact",
          expectedEntry: {
            lifecycleRevision: expectedLifecycleRevision,
            activeWriterRunId: expectedWriterRunId ?? selected.activeWriterRunId ?? null,
          },
          assertCurrent: assertWritable,
          assertNativeCurrent,
        },
      );
      if (!verified) {
        throw new Error("native prompt admission disappeared before annotation");
      }
      return rewritten;
    } finally {
      entryAuthority.release();
    }
  };
  return async (annotation) => {
    const capturedAnnotation = {
      mirrorIdentity: annotation.mirrorIdentity,
      upstreamUserText: annotation.upstreamUserText,
      mirrorOrigin: annotation.mirrorOrigin,
      mirrorSourceFingerprint: annotation.mirrorSourceFingerprint,
    };
    if (admittedMessage.excludeFromContext && !owner.sentToProvider()) {
      if (owner.rewriteRecording && owner.rewriteRecording !== rewrite) {
        assertLive();
      }
      owner.rewriteRecording = rewrite;
    }
    const rewritten = await rewrite((current) => {
      const annotatedMessage = prepareUserTurnTranscriptAnnotation(
        current,
        capturedAnnotation,
        params.runId,
      );
      return isDeepStrictEqual(annotatedMessage, current) ? undefined : annotatedMessage;
    });
    if (rewritten) {
      admission = { ...admission, generation: rewritten.generation };
      admittedMessage = structuredClone(rewritten.message);
      owner.refresh({ ...admission }, rewritten.message);
      await waitForSessionTranscriptProjection(admission, params.abortSignal);
    }
    assertLive();
    if (rewritten) {
      await publishTranscriptUpdate(admission, {
        message: rewritten.message,
        messageId: admission.entryId,
        messageSeq: admission.activeMessagePosition + 1,
        anchor: admission,
      });
      assertLive();
    }
  };
}
