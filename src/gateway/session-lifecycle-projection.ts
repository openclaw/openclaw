import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  deriveSessionLifecycleSnapshot,
  resolveSessionLifecycleTerminal,
  derivePersistedSessionLifecyclePatch,
  type LifecycleEventLike,
} from "../config/sessions/session-run-lifecycle-projection.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { isAgentEventLifecycleGenerationCurrent } from "../infra/agent-events.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry-state.js";
import { resolveSessionRunError } from "../sessions/session-run-error-format.js";
import { resolvePublicLifecycleErrorNotice } from "../shared/assistant-error-format.js";
import {
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import { readRunFailureCause } from "../shared/run-failure-notice.js";

export function workflowDeliveryState(route: InternalSessionEntry["$backgroundTurn"]) {
  const delivery = route?.delivery;
  if (typeof delivery !== "object") {
    return delivery;
  }
  return isAgentEventLifecycleGenerationCurrent(delivery.pendingGeneration) ? "pending" : "failed";
}

export function hasOutstandingWorkflowResult(route: InternalSessionEntry["$backgroundTurn"]) {
  const state = workflowDeliveryState(route);
  return state === "waiting" || state === "failed";
}

export function resolveLifecycleFailureSummary(
  event: LifecycleEventLike,
  includeProviderDetails = true,
): string | undefined {
  const { terminal, status } = resolveSessionLifecycleTerminal(event);
  if (
    (status === "failed" || status === "timeout") &&
    event.data?.errorKind !== "state_contention"
  ) {
    const notice = resolvePublicLifecycleErrorNotice(event.data);
    if (notice) {
      return includeProviderDetails ? notice.text : stripProviderErrorDetails(notice.text);
    }
  }
  return terminal && status
    ? resolveSessionRunError(
        {
          ...terminal,
          ...(terminal.error && !includeProviderDetails
            ? {
                error: readRunFailureCause(event.data?.errorObservation)
                  ? renderProviderErrorWithoutDetails(terminal.error, event.data?.errorObservation)
                  : stripProviderErrorDetails(terminal.error),
              }
            : {}),
          errorKind: event.data?.errorKind,
        },
        status,
      )
    : undefined;
}

function resolveHistoryLifecycleFailureSummary(event: LifecycleEventLike): string | undefined {
  return resolveLifecycleFailureSummary(
    event,
    isProviderErrorDetailsEnabled(getRuntimeConfigSnapshot() ?? undefined, "history"),
  );
}

export function deriveGatewaySessionLifecycleSnapshot(
  params: Omit<Parameters<typeof deriveSessionLifecycleSnapshot>[0], "lastRunError">,
) {
  return deriveSessionLifecycleSnapshot({
    ...params,
    lastRunError: resolveHistoryLifecycleFailureSummary(params.event),
  });
}

export function deriveGatewaySessionLifecycleProjectionPatch(params: {
  entry?: Parameters<typeof derivePersistedSessionLifecyclePatch>[0]["entry"];
  event: LifecycleEventLike;
}): ReturnType<typeof deriveGatewaySessionLifecycleSnapshot> {
  const {
    $backgroundTurn: _backgroundTurn,
    lifecycleRunId: _lifecycleRunId,
    lifecycleRestartScope: _lifecycleRestartScope,
    ...patch
  } = derivePersistedSessionLifecyclePatch({
    ...params,
    currentLifecycleGeneration: getAgentRunLifecycleGeneration(),
    lastRunError: resolveHistoryLifecycleFailureSummary(params.event),
  });
  return patch;
}
