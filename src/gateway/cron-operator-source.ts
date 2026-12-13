import { isDeepStrictEqual } from "node:util";
import type { createHeadlessDeadlineScope } from "../agents/code-mode-headless.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { CronCompletionDeliveryFence } from "../cron/delivery-attempt-fence.js";
import { isCronScriptClonerSource } from "../cron/human-owner.js";
import { CronOperatorSourceError } from "../cron/operator-source-error.js";
import { resolveCronOperatorExecutionRevision } from "../cron/service/jobs-tool-policy.js";
import { isCronOperatorSourceParent } from "../cron/session-target.js";
import type { CronJobPatch, CronStoredJob } from "../cron/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import {
  operatorScopeSatisfied,
  intersectOperatorScopes,
} from "../shared/operator-scope-compat.js";
import { isSameOpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";
import { operatorRefusalText } from "./operator-refusal.js";
import {
  hasAutomationAdminDelegation,
  gatewayOperatorSnapshot,
  decodeGatewayOperatorRecoverySource,
  type RestartRecoveryOperatorSource,
} from "./operator-run-recovery-source.codec.js";
import {
  restoreScheduledAutomationOperator,
  type RestoredGatewayOperatorAuthority,
} from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

/** Re-admit a job's captured parent-conversation source, never a session owner or ambient scheduler. */
export async function restoreCronOperatorSource(params: {
  job: CronStoredJob;
  /** Condition/script runners supply the same current Gateway owner explicitly. */
  context?: GatewayRequestContext;
  /** The chat this run executes in, by key; the restored authority lives until that chat is deleted. */
  target?: { agentId: string; sessionKey: string };
  signal?: AbortSignal;
  /** The caller is starting a process directly on the Gateway host. */
  executionHost?: "gateway";
  deliveryAttemptFence: CronCompletionDeliveryFence | null;
  sourceGuard?: () => void;
}) {
  if (!params.job.operatorSource) {
    if (params.job.requiresOperatorSource) {
      throw new CronOperatorSourceError(
        operatorRefusalText("automation-script-source-required", "run this script"),
      );
    }
    return undefined;
  }
  let operator: RestoredGatewayOperatorAuthority | undefined;
  try {
    const captured = params.job.operatorSource;
    const source = decodeGatewayOperatorRecoverySource(captured.source);
    const target =
      params.target ??
      (source.kind === "gateway"
        ? undefined
        : { agentId: source.agentId, sessionKey: source.sessionKey });
    const context =
      params.context ?? getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext?.();
    const guard = params.sourceGuard ?? params.deliveryAttemptFence?.assertCurrent;
    if (!context || !guard) {
      throw new Error("Scheduled operator continuation requires its live Gateway operation");
    }
    // The source's conversation is linked by key: edits and resets of that chat keep it.
    let admitted = false;
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      // Ordinary jobs can be forced while paused; later disable/remove edits
      // revoke this exact occurrence through its existing cancellation owner.
      guard();
      if (admitted) {
        return;
      }
      const current: CronStoredJob | undefined = context.cron.getJob(params.job.id);
      if (
        current?.requiresOperatorSource &&
        (!current.enabled ||
          current.state.autoDisabled ||
          !isCronScriptClonerSource(current, source))
      ) {
        throw new Error(
          operatorRefusalText("automation-script-source-required", "run this script"),
        );
      }
      const policy = current?.scheduledToolPolicy;
      if (
        context.resolveGatewayContext?.() !== context ||
        !current ||
        current.operatorSource?.executionRevision !==
          resolveCronOperatorExecutionRevision(current) ||
        tryResolveCronJobEffectiveAgentId(current, context.cron.getDefaultAgentId()) !==
          source.agentId ||
        (target && target.agentId !== source.agentId) ||
        (source.kind !== "gateway" &&
          ((current.payload.kind !== "agentTurn" &&
            !gatewayOperatorSnapshot(source)?.openclawIdPrincipal) ||
            !(
              (policy?.mode === "account" && policy.ownerSessionKey === source.sessionKey) ||
              (gatewayOperatorSnapshot(source)?.openclawIdPrincipal &&
                current.schedule.kind === "stream" &&
                current.payload.kind === "command")
            ) ||
            current.owner?.sessionKey !== source.sessionKey ||
            !isCronOperatorSourceParent(current, source.sessionKey))) ||
        !isDeepStrictEqual(current.operatorSource, captured)
      ) {
        throw new Error(
          "Scheduled operator continuation definition or conversation changed; recreate it from an authenticated turn",
        );
      }
    };
    assertCurrent();
    operator = await restoreScheduledAutomationOperator({
      executionHost: params.executionHost,
      requiredStartScope:
        params.job.payload.kind === "command" ||
        params.job.schedule.kind === "on-exit" ||
        params.job.schedule.kind === "stream"
          ? "operator.write"
          : undefined,
      agentId: target?.agentId ?? source.agentId,
      source:
        source.kind === "channel"
          ? { kind: "channel", snapshot: source.snapshot }
          : { kind: "gateway", snapshot: source.snapshot },
      context,
      assertCurrent,
    });
    assertCurrent();
    admitted = true;
    return operator;
  } catch (error) {
    operator?.release();
    if (
      isOperatorAuthorityUnavailable(error) ||
      (error instanceof GatewayDispatchUnavailableError && error.retryable)
    ) {
      throw error;
    }
    // Restart and cancellation end this attempt; they say nothing about the stored source.
    if (params.signal?.aborted || isAbortError(error)) {
      throw error;
    }
    throw new CronOperatorSourceError(error);
  }
}

/** A headless condition or payload retains its original parent and releases its abort subscription. */
export async function restoreCronScriptOperatorSource(
  job: CronStoredJob,
  context: GatewayRequestContext | undefined,
  scope: ReturnType<typeof createHeadlessDeadlineScope>,
  deliveryAttemptFence: CronCompletionDeliveryFence | null,
) {
  const operator = await scope.wait(
    restoreCronOperatorSource({ job, context, signal: scope.signal, deliveryAttemptFence }),
  );
  if (!operator) {
    return undefined;
  }
  const signal = operator.authority.signal;
  const onRevoked = () => scope.cleanup();
  const release = () => {
    signal?.removeEventListener("abort", onRevoked);
    operator.release();
  };
  try {
    signal?.addEventListener("abort", onRevoked, { once: true });
    signal?.throwIfAborted();
    return { ...operator, release, [Symbol.dispose]: release };
  } catch (error) {
    release();
    throw error;
  }
}

type CronSourceCapture = {
  operatorSource?: RestartRecoveryOperatorSource;
  assertOperatorSourceCurrent?: () => void;
  disposeOperatorSource?: () => void;
};

/** Timing controls retain the task's requester; they never promote its code to the editing admin. */
export function retainCronControlSource<T extends CronSourceCapture>(params: {
  job: CronStoredJob;
  patch: CronJobPatch;
  capture: T;
  context: GatewayRequestContext;
  allowControlBootstrap?: boolean;
}): Omit<T, "operatorSource"> & CronSourceCapture {
  const previous = params.job.operatorSource;
  const fresh = params.capture.operatorSource;
  const processDefinition =
    params.patch.schedule !== undefined &&
    (params.job.schedule.kind === "stream" ||
      params.patch.schedule.kind === "stream" ||
      ((params.job.schedule.kind === "on-exit" || params.patch.schedule.kind === "on-exit") &&
        !isDeepStrictEqual(params.job.schedule, params.patch.schedule)));
  const controlOnly =
    !params.job.requiresOperatorSource &&
    !processDefinition &&
    Object.keys(params.patch).every((key) =>
      ["schedule", "enabled", "description", "displayName"].includes(key),
    );
  if (!previous) {
    if (!controlOnly || params.allowControlBootstrap) {
      return params.capture;
    }
    return {
      ...params.capture,
      operatorSource: undefined,
      assertOperatorSourceCurrent: () => {
        params.capture.assertOperatorSourceCurrent?.();
        if (params.context.cron.getJob(params.job.id)?.operatorSource !== undefined) {
          throw new Error("Original automation source changed during the control edit.");
        }
      },
    };
  }
  if (
    controlOnly &&
    previous.executionRevision !== resolveCronOperatorExecutionRevision(params.job)
  ) {
    throw new TypeError("This automation's authenticated source no longer matches its definition.");
  }
  const assertPreviousCurrent = () => {
    params.capture.assertOperatorSourceCurrent?.();
    if (!isDeepStrictEqual(params.context.cron.getJob(params.job.id)?.operatorSource, previous)) {
      throw new Error("The automation's original source changed during the control edit.");
    }
  };
  const sameRequester = fresh && previous.source.snapshot.profileId === fresh.snapshot.profileId;
  if (!controlOnly) {
    if (!fresh) {
      throw new TypeError(
        "Changing this automation requires current authenticated source authority.",
      );
    }
    const involvesChannel = previous.source.kind === "channel" || fresh?.kind === "channel";
    const sameChannel =
      previous.source.kind === "channel" &&
      fresh?.kind === "channel" &&
      isDeepStrictEqual(previous.source.snapshot.reference, fresh.snapshot.reference);
    if (!sameRequester || (involvesChannel && !sameChannel)) {
      throw new TypeError(
        "Changing this automation's execution requires its original requester or explicit ownership reauthorization.",
      );
    }
    return params.capture;
  }
  // A channel or participant grant is never refreshed from an editing administrator.
  const previousGateway = gatewayOperatorSnapshot(previous.source);
  const freshGateway = gatewayOperatorSnapshot(fresh);
  if (
    previous.source.kind === "gateway" &&
    fresh?.kind === "gateway" &&
    previousGateway &&
    freshGateway &&
    !previousGateway.participationCeiling &&
    sameRequester &&
    isSameOpenClawIdTunnelPrincipal(
      previousGateway.openclawIdPrincipal,
      freshGateway.openclawIdPrincipal,
    ) &&
    isDeepStrictEqual(previousGateway.rolePolicy, freshGateway.rolePolicy)
  ) {
    const scopes = intersectOperatorScopes(freshGateway.scopes, previousGateway.scopes);
    return {
      ...params.capture,
      operatorSource: freezeJsonSnapshot({
        ...fresh!,
        snapshot: {
          ...freshGateway,
          scopes,
          modelPolicy: previousGateway.modelPolicy,
          localOperator: previousGateway.localOperator && freshGateway.localOperator,
          ...(freshGateway.sourceIngress !== "principal"
            ? {
                automationAdmin:
                  hasAutomationAdminDelegation(previousGateway) &&
                  hasAutomationAdminDelegation(freshGateway) &&
                  operatorScopeSatisfied("operator.admin", scopes),
              }
            : {}),
          controlUiAdmin:
            previousGateway.controlUiAdmin &&
            freshGateway.controlUiAdmin &&
            operatorScopeSatisfied("operator.admin", scopes),
        },
      }) as RestartRecoveryOperatorSource,
      assertOperatorSourceCurrent: assertPreviousCurrent,
    };
  }
  return {
    ...params.capture,
    operatorSource: previous.source,
    assertOperatorSourceCurrent: assertPreviousCurrent,
  };
}
