import { agentHookHistoryContextField } from "../../../gateway/agent-hook-history-reader.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../../../plugins/hook-agent-context.js";
import type { PluginHookAgentContext } from "../../../plugins/hook-types.js";
import { readAdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { buildAgentHookMemoryAudienceFields } from "../../harness/hook-context.js";
import { resolveEffectiveSessionReadOnly } from "../../session-permission-exec-mode.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type EmbeddedAgentHookRun = Pick<
  EmbeddedRunAttemptParams,
  | "abortSignal"
  | "runId"
  | "jobId"
  | "sessionId"
  | "sessionKey"
  | "workspaceDir"
  | "trigger"
  | "memoryAudience"
  | "sandbox"
  | "permissionMode"
  | "isTurnTainted"
  | "sessionTarget"
> &
  Partial<Pick<EmbeddedRunAttemptParams, "admittedRunContext">> &
  Parameters<typeof buildAgentHookContextChannelFields>[0] &
  Parameters<typeof buildAgentHookContextIdentityFields>[0];

export function buildEmbeddedAgentHookContext(
  run: EmbeddedAgentHookRun,
  agentId: string,
  trace: PluginHookAgentContext["trace"],
) {
  return {
    runId: run.runId,
    jobId: run.jobId,
    trace,
    agentId,
    sessionKey: run.sessionKey,
    sessionId: run.sessionId,
    ...buildAgentHookMemoryAudienceFields(run.memoryAudience, run.sessionKey),
    sandboxed: run.sandbox?.enabled === true,
    // Cancellation can retire the operator lease before after-turn hooks settle.
    // Never reacquire its authority or discard the attempt’s replay evidence.
    readOnly:
      run.abortSignal?.aborted === true ||
      resolveEffectiveSessionReadOnly({
        sessionPermissionPolicy: run.permissionMode ? { mode: run.permissionMode } : undefined,
        participationCeiling: readAdmittedRunOperatorAuthority(run.admittedRunContext)
          ?.participationCeiling,
      }),
    workspaceDir: run.workspaceDir,
    trigger: run.trigger,
    ...(run.isTurnTainted ? { turnTainted: run.isTurnTainted() } : {}),
    ...buildAgentHookContextChannelFields(run),
    ...buildAgentHookContextIdentityFields(run),
    ...agentHookHistoryContextField(run.sessionTarget, run.abortSignal),
  };
}
