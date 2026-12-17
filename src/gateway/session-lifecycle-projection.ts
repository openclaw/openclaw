import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  deriveSessionLifecycleSnapshot,
  resolveSessionLifecycleTerminal,
  derivePersistedSessionLifecyclePatch,
  type LifecycleEventLike,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry-state.js";
import { resolveSessionRunError } from "../sessions/session-run-error-format.js";
import { resolvePublicLifecycleErrorNotice } from "../shared/assistant-error-format.js";
import {
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import { readRunFailureCause } from "../shared/run-failure-notice.js";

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
      const text = includeProviderDetails ? notice.text : stripProviderErrorDetails(notice.text);
      return notice.source === "policy" || event.data?.summaryAsTitle === true
        ? text
        : resolveSessionRunError({ error: text, errorKind: event.data?.errorKind }, status);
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
