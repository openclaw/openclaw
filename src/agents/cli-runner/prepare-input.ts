import { getRuntimeConfig } from "../../config/config.js";
import type { RunCliAgentParams } from "./types.js";
export function resolveCliPrepareInput(inputParams: RunCliAgentParams) {
  let params = inputParams.config ? inputParams : { ...inputParams, config: getRuntimeConfig() };
  if (params.sessionManager) {
    // Caller-owned memory is authoritative even when empty. Correlation and native
    // bindings survive; borrowed durable paths, writers, and turn leases do not.
    params = {
      ...params,
      sessionFile: `in-memory:${params.sessionManager.getSessionId()}`,
      sessionTarget: undefined,
      storePath: undefined,
      expectedLifecycleRevision: undefined,
      expectedWriterRunId: undefined,
      userTurnTranscriptRecorder: undefined,
      persistAssistantTranscript: undefined,
      prepareAssistantTranscriptMessage: undefined,
      contextEngineLogicalTurnLease: undefined,
      onContextEngineTurnCandidate: undefined,
    };
  }
  return params;
}
