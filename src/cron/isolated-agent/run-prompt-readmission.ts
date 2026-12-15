import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { isPreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime-admission-errors.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../../agents/prepared-model-runtime-generation-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import type { CronRunExecutionParams } from "./run-execution.types.js";

export type CronUserTurn = {
  promptText: string;
  recorder: UserTurnTranscriptRecorder;
  canReadmitRuntime: boolean;
};

/** Keep the retry budget and recorder together across candidate and live model changes. */
export function prepareCronUserTurn(
  params: Pick<
    CronRunExecutionParams,
    | "agentId"
    | "cronSession"
    | "runSessionKey"
    | "inputProvenance"
    | "workspaceDir"
    | "cfgWithAgentDefaults"
  >,
  promptText: string,
  pendingUserTurn: CronUserTurn | undefined,
) {
  const sessionTarget = {
    agentId: params.agentId,
    sessionId: params.cronSession.sessionEntry.sessionId,
    sessionKey: params.runSessionKey,
    storePath: params.cronSession.storePath,
  };
  const userTurn =
    pendingUserTurn?.promptText === promptText
      ? pendingUserTurn
      : {
          promptText,
          canReadmitRuntime: true,
          recorder: createUserTurnTranscriptRecorder({
            input: { text: promptText, provenance: params.inputProvenance },
            target: {
              ...sessionTarget,
              sessionEntry: params.cronSession.sessionEntry,
              cwd: params.workspaceDir,
              config: params.cfgWithAgentDefaults,
            },
            beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
            errorContext: "cron user turn transcript",
          }),
        };
  return { sessionTarget, userTurn };
}

export function runCronPromptEntry(
  entryParams: Parameters<typeof runEmbeddedAgentEntry>[0],
  userTurn: CronUserTurn,
  abortSignal: AbortSignal | undefined,
  currentAttemptCommittedMedia: () => boolean,
) {
  const runEntry = () => runEmbeddedAgentEntry(entryParams);
  return runEntry().catch((error: unknown) => {
    if (
      !isPreparedModelRuntimePublicationSupersededError(error) ||
      !userTurn.canReadmitRuntime ||
      abortSignal?.aborted ||
      currentAttemptCommittedMedia()
    ) {
      throw error;
    }
    userTurn.canReadmitRuntime = false;
    return runOutsidePreparedModelRuntimePluginGenerationScope(() =>
      runOutsidePluginRuntimeGenerationScope(runEntry),
    );
  });
}
