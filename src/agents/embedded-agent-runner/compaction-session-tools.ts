import { toToolDefinitions } from "../agent-tool-definition-adapter.js";
import { supportsModelTools } from "../model-tool-support.js";
import type { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { sessionManagerReadTranscriptBranch } from "../sessions/session-manager-view-types.js";
import type { PreparedCompactionRuntime } from "./prepared-compaction-runtime.js";
import { readSessionSentTools } from "./session-prompt-state.js";
export function prepareCompactionSessionTools(
  runtime: PreparedCompactionRuntime,
  sessionManager: ReturnType<typeof guardSessionManager> | undefined,
  preparedCompaction: boolean,
) {
  const {
    params,
    provider,
    modelId,
    effectiveModel,
    effectiveTools,
    sessionAgentId,
    effectiveCwd,
    sandboxSessionKey,
  } = runtime;
  // Summary requests carry no tools; this session's tools only estimate the request the
  // conversation sends after compaction, so prefer its sent definitions to the registry.
  const sentTools =
    !preparedCompaction && sessionManager && supportsModelTools(effectiveModel)
      ? readSessionSentTools(sessionManager[sessionManagerReadTranscriptBranch](), {
          provider,
          modelId,
          model: effectiveModel,
        })
      : [];
  const createCustomTools = () =>
    toToolDefinitions(
      sentTools ?? effectiveTools,
      {
        agentId: sessionAgentId,
        config: params.config,
        cwd: effectiveCwd,
        sessionKey: sandboxSessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        channelId: params.currentChannelId,
      },
      undefined,
    );
  // The session runtime treats `tools` as a name allowlist during session creation. Pass the
  // exact OpenClaw-managed registrations so custom tools survive startup.
  const customTools = preparedCompaction ? [] : createCustomTools();

  return { sentTools, customTools };
}
