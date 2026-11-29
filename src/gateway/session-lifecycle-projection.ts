import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  deriveSessionLifecycleSnapshot,
  resolveSessionLifecycleTerminal,
  derivePersistedSessionLifecyclePatch,
  type LifecycleEventLike,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry-state.js";
import { resolveSessionRunError } from "../sessions/session-run-error-format.js";
import { formatProviderCyberPolicyText } from "../shared/assistant-error-format.js";

export function resolveLifecycleFailureSummary(event: LifecycleEventLike): string | undefined {
  const { terminal, status } = resolveSessionLifecycleTerminal(event);
  if (
    (status === "failed" || status === "timeout") &&
    event.data?.errorKind !== "state_contention"
  ) {
    const notice = formatProviderCyberPolicyText(
      asOptionalRecord(event.data?.errorObservation)?.providerErrorCode,
    );
    if (notice) {
      // Rows and lifecycle fallback snapshots expose the summary, not the private receipt.
      return notice;
    }
  }
  return terminal && status
    ? resolveSessionRunError({ ...terminal, errorKind: event.data?.errorKind }, status)
    : undefined;
}

export function deriveGatewaySessionLifecycleSnapshot(
  params: Omit<Parameters<typeof deriveSessionLifecycleSnapshot>[0], "lastRunError">,
) {
  return deriveSessionLifecycleSnapshot({
    ...params,
    lastRunError: resolveLifecycleFailureSummary(params.event),
  });
}

export function deriveGatewaySessionLifecycleProjectionPatch(params: {
  entry?: Parameters<typeof derivePersistedSessionLifecyclePatch>[0]["entry"];
  event: LifecycleEventLike;
}): ReturnType<typeof deriveGatewaySessionLifecycleSnapshot> {
  const {
    lifecycleRunId: _lifecycleRunId,
    lifecycleRestartScope: _lifecycleRestartScope,
    ...patch
  } = derivePersistedSessionLifecyclePatch({
    ...params,
    currentLifecycleGeneration: getAgentRunLifecycleGeneration(),
    lastRunError: resolveLifecycleFailureSummary(params.event),
  });
  return patch;
}
