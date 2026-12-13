import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import { runAgentHarnessAttempt } from "../../harness/selection.js";
import type { AgentRuntimeModelAttempt, AgentRuntimePlan } from "../../runtime-plan/types.js";
import { copyCoreTtsAttemptResultProvenance } from "../../tools/tts-tool-result-provenance.js";
import { prepareAgentWorkspaceAttachments } from "../../workspace-access.js";
import type { NativeAwareEmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./types.js";

export function resolveRuntimeModelAttempt(
  runtimePlan: AgentRuntimePlan | undefined,
): AgentRuntimeModelAttempt | undefined {
  const credentialSource = runtimePlan?.auth.credentialSource;
  return credentialSource
    ? {
        provider: runtimePlan.resolvedRef.provider,
        model: runtimePlan.resolvedRef.modelId,
        credentialSource,
      }
    : undefined;
}

export async function runEmbeddedAttemptWithBackend(
  params: NativeAwareEmbeddedRunAttemptParams,
  nativeSessionRuntime?: Parameters<typeof runAgentHarnessAttempt>[1],
  attachmentMedia = params.media,
): Promise<EmbeddedRunAttemptResult> {
  const assertAdmittedCurrent = params.admittedRunContext
    ? resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)
    : undefined;
  const attachmentNote = await prepareAgentWorkspaceAttachments({
    workspaceDir: params.workspaceDir,
    turn: {
      config: params.config,
      media: attachmentMedia,
      timeoutMs: params.timeoutMs,
      abortSignal: params.abortSignal,
      userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
    },
    assertCurrent: () => {
      if (!assertAdmittedCurrent) {
        throw new Error("Workspace attachment preparation requires active admitted run authority");
      }
      assertAdmittedCurrent();
      params.hostCapabilities?.assertActive();
    },
  });
  const preparedParams = attachmentMedia?.length
    ? { ...params, inputAttachmentMedia: attachmentMedia }
    : params;
  const result = await runAgentHarnessAttempt(
    attachmentNote
      ? {
          ...preparedParams,
          prompt: `${params.prompt}\n\n${attachmentNote}`,
          transcriptPrompt: params.transcriptPrompt ?? params.prompt,
        }
      : preparedParams,
    nativeSessionRuntime,
  );
  const {
    modelAttempt: _backendModelAttempt,
    runtimeModelSelection,
    requesterContinuationSettled: _backendContinuationSettled,
    ...attempt
  } = result;
  const modelAttempt = resolveRuntimeModelAttempt(params.runtimePlan);
  const acceptedSessionSpawns = mergeAcceptedSessionSpawnsForRun(
    params.admittedRunContext.operationalRunInstance,
    result.acceptedSessionSpawns,
  );
  return copyCoreTtsAttemptResultProvenance(result, {
    ...attempt,
    ...(acceptedSessionSpawns.length ? { acceptedSessionSpawns } : {}),
    ...(modelAttempt ? { modelAttempt } : {}),
    ...(nativeSessionRuntime && runtimeModelSelection
      ? {
          runtimeModelSelection: {
            provider: runtimeModelSelection.provider,
            model: runtimeModelSelection.model,
          },
        }
      : {}),
  });
}
