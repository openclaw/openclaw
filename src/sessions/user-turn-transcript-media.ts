import {
  identifyChannelInputMedia,
  stageSessionPendingInput,
} from "../config/sessions/session-accessor.pending-inputs.js";
import { resolveSessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.transcript-target.js";
import { readQueuedChatInputAdmission } from "../gateway/queued-chat-input-admission.js";
import { observeDiagnosticsTimelinePhases } from "../infra/diagnostics-timeline.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { persistUserTurnTranscript } from "./user-turn-transcript.persistence.js";
import type {
  UserTurnTranscriptRecorder,
  UserTurnTranscriptTarget,
} from "./user-turn-transcript.types.js";

const uncertainInputOwners = new WeakSet<UserTurnTranscriptRecorder>();

function retainUncertainInputMedia(recorder: UserTurnTranscriptRecorder, error: unknown): never {
  if (hasSqliteWorkerOutcomeUnknown(error)) {
    uncertainInputOwners.add(recorder);
  }
  throw error;
}

export function retainsUserTurnTranscriptMedia(recorder: UserTurnTranscriptRecorder): boolean {
  return (
    recorder.hasPersisted() ||
    recorder.getPendingInputMessage?.() !== undefined ||
    uncertainInputOwners.has(recorder)
  );
}

export async function stageUserTurnPendingInput(
  recorder: UserTurnTranscriptRecorder,
  target: UserTurnTranscriptTarget,
  options: Parameters<typeof stageSessionPendingInput>[1] & {
    storageTarget?: Parameters<
      NonNullable<UserTurnTranscriptRecorder["stageApproved"]>
    >[0]["storageTarget"];
  },
): ReturnType<typeof stageSessionPendingInput> {
  using phase = observeDiagnosticsTimelinePhases("persist.stage.runtimeTarget");
  const config = target.config;
  const { storageTarget, ...stageOptions } = options;
  const runtimeTarget =
    storageTarget ?? (await resolveSessionTranscriptRuntimeTarget(target, config));
  phase.mark("persist.stage.custody");
  const replay = readQueuedChatInputAdmission(options.runId);
  try {
    const sourceMedia =
      options.reclaimCancelledSourceTurn && !options.requestFingerprint
        ? await identifyChannelInputMedia(options.message, target.cwd)
        : undefined;
    return await stageSessionPendingInput(
      { ...target, ...runtimeTarget },
      {
        ...stageOptions,
        sourceMedia,
        reattachInputId: replay?.target.inputId ?? options.reattachInputId,
        assertFreshInputCurrent: recorder.assertOriginalInputCommit,
        config,
      },
    );
  } catch (error) {
    return retainUncertainInputMedia(recorder, error);
  }
}

export async function persistUserTurnInput(
  recorder: UserTurnTranscriptRecorder,
  params: Parameters<typeof persistUserTurnTranscript>[0],
): ReturnType<typeof persistUserTurnTranscript> {
  try {
    return await persistUserTurnTranscript(params);
  } catch (error) {
    return retainUncertainInputMedia(recorder, error);
  }
}
