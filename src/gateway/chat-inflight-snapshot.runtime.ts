import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  getRpcSourceIdentity,
  getRpcSourceStartedAt,
  resolveRpcSourceSessionProgressState,
  listRpcSourceEntries,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { captureRpcSourceScopeMatcher, type SessionRuntimeScope } from "./session-runtime-scope.js";

/** Select the newest visible run for this Gateway's physical session store. */
export function selectInFlightRun(
  params: SessionRuntimeScope & {
    requestedSessionKey: string;
    canonicalSessionKey: string;
    agentId?: string;
    defaultAgentId?: string;
  },
) {
  const matchesScope = captureRpcSourceScopeMatcher(params);
  const matchesKey = (entry: RpcSourceRef, key: string): boolean => {
    const identity = getRpcSourceIdentity(entry);
    if (identity.sessionKey !== key) {
      return false;
    }
    if (key !== "global") {
      return true;
    }
    const requestedAgentId =
      normalizeOptionalLowercaseString(params.agentId) ??
      normalizeOptionalLowercaseString(params.defaultAgentId);
    if (!requestedAgentId) {
      return false;
    }
    const runAgentId =
      normalizeOptionalLowercaseString(identity.agentId) ??
      normalizeOptionalLowercaseString(params.defaultAgentId);
    return runAgentId === requestedAgentId;
  };
  let best: { runId: string; startedAtMs: number | undefined } | undefined;
  for (const [runId, entry] of listRpcSourceEntries()) {
    if (
      !matchesScope(entry) ||
      !resolveRpcSourceSessionProgressState(entry) ||
      entry.adapter.controlUiVisible === false ||
      entry.input.abortSignal.aborted ||
      entry.adapter.kind === "agent" ||
      (!matchesKey(entry, params.requestedSessionKey) &&
        !matchesKey(entry, params.canonicalSessionKey))
    ) {
      continue;
    }
    const startedAtMs = getRpcSourceStartedAt(entry);
    // Timestamp wins over insertion order; runId breaks ties deterministically.
    if (
      best === undefined ||
      (startedAtMs ?? 0) > (best.startedAtMs ?? 0) ||
      ((startedAtMs ?? 0) === (best.startedAtMs ?? 0) && runId > best.runId)
    ) {
      best = { runId, startedAtMs };
    }
  }
  // Accepted preparation must replay before execution starts or any text arrives.
  return best;
}
