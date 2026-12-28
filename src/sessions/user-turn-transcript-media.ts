import {
  identifyChannelInputMedia,
  stageSessionPendingInput,
} from "../config/sessions/session-accessor.pending-inputs.js";
import { resolveSessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.transcript-target.js";
import { readQueuedChatInputAdmission } from "../gateway/queued-chat-input-admission.js";
import { observeDiagnosticsTimelinePhases } from "../infra/diagnostics-timeline.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { buildPersistedUserTurnMessage } from "./user-turn-transcript.message.js";
import { persistUserTurnTranscript } from "./user-turn-transcript.persistence.js";
import type {
  CreateUserTurnTranscriptRecorderParams,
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
    resolveOriginalChannelInput?: CreateUserTurnTranscriptRecorderParams["resolveOriginalChannelInput"];
    storageTarget?: Parameters<
      NonNullable<UserTurnTranscriptRecorder["stageApproved"]>
    >[0]["storageTarget"];
  },
): ReturnType<typeof stageSessionPendingInput> {
  using phase = observeDiagnosticsTimelinePhases("persist.stage.runtimeTarget");
  const config = target.config;
  const { storageTarget, resolveOriginalChannelInput, ...stageOptions } = options;
  const runtimeTarget =
    storageTarget ?? (await resolveSessionTranscriptRuntimeTarget(target, config));
  phase.mark("persist.stage.custody");
  const replay = readQueuedChatInputAdmission(options.runId);
  try {
    const sourceMedia =
      options.reclaimCancelledSourceTurn && !options.requestFingerprint
        ? await identifyChannelInputMedia(options.message, target.cwd)
        : undefined;
    const scope = { ...target, ...runtimeTarget };
    const staging = {
      ...stageOptions,
      sourceMedia,
      reattachInputId: replay?.target.inputId ?? options.reattachInputId,
      assertFreshInputCurrent: recorder.assertOriginalInputCommit,
      config,
    };
    let mismatch = false;
    const receipt = await stageSessionPendingInput(scope, {
      ...staging,
      onCancelledSourceMismatch: resolveOriginalChannelInput
        ? () => {
            mismatch = true;
          }
        : options.onCancelledSourceMismatch,
    });
    if (!mismatch) {
      return receipt;
    }
    const original = await resolveOriginalChannelInput?.();
    if (!original) {
      throw new Error("Pending input idempotency key conflicts with the accepted input");
    }
    const message = buildPersistedUserTurnMessage(original);
    const reclaimed = await stageSessionPendingInput(scope, {
      ...staging,
      message,
      sourceMedia: await identifyChannelInputMedia(message, target.cwd),
    });
    if (reclaimed) {
      if (!reclaimed.refreshChannelMessage) {
        throw new Error("Missing channel input promotion receipt");
      }
      await reclaimed.refreshChannelMessage(options.message, target.cwd);
    }
    return reclaimed;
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
