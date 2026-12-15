import { isDeepStrictEqual } from "node:util";
import type { createHeadlessDeadlineScope } from "../agents/code-mode-headless.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { CronCompletionDeliveryFence } from "../cron/delivery-attempt-fence.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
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
import { captureResidentUserProfileAccess } from "../state/user-profile-list.js";
import { isSameOpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";
import { OperatorRefusalError, operatorRefusalText } from "./operator-refusal.js";
import { isOperatorRoleEnforcedFor, operatorRoleSubject } from "./operator-role-enforcement.js";
import {
  hasAutomationAdminDelegation,
  decodeGatewayOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import type { RestartRecoveryOperatorSource } from "./operator-run-recovery-source.codec.js";
import {
  restoreScheduledAutomationOperator,
  type RestoredGatewayOperatorAuthority,
} from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { restoreSessionOperatorSource } from "./session-operator-sources.js";

export async function restoreCronOperatorSource(params: {
  job: CronStoredJob;
  context?: GatewayRequestContext;
  target?: { agentId: string; sessionKey: string };
  signal?: AbortSignal;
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
    return await restoreCronRequesterSessionSource(params);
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
    let admitted = false;
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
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
          ((current.payload.kind !== "agentTurn" && !source.snapshot.openclawIdPrincipal) ||
            !(
              (policy?.mode === "account" && policy.ownerSessionKey === source.sessionKey) ||
              (source.snapshot.openclawIdPrincipal &&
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
      source: { kind: "gateway", snapshot: source.snapshot },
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
    if (params.signal?.aborted || isAbortError(error)) {
      throw error;
    }
    throw new CronOperatorSourceError(error);
  }
}

async function restoreCronRequesterSessionSource(
  params: Parameters<typeof restoreCronOperatorSource>[0],
): Promise<RestoredGatewayOperatorAuthority | undefined> {
  const { job, target } = params;
  const requester = resolveScheduledRequester(job);
  const context =
    params.context ?? getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext?.();
  const guard = params.sourceGuard ?? params.deliveryAttemptFence?.assertCurrent;
  if (
    requester.kind !== "profile" ||
    !target ||
    !context ||
    !guard ||
    job.ownerTransferPending ||
    job.payload.kind !== "agentTurn" ||
    job.sessionTarget === "isolated"
  ) {
    return undefined;
  }
  const subject = operatorRoleSubject(
    captureResidentUserProfileAccess(requester.profileId).readCurrentFacts(),
  );
  try {
    return await restoreSessionOperatorSource({
      ...target,
      context,
      profileId: requester.profileId,
      memberOnly:
        isOperatorRoleEnforcedFor(context.getRuntimeConfig(), subject) && !subject.openclawIdMember,
      assertCurrent: () => {
        params.signal?.throwIfAborted();
        guard();
      },
    });
  } catch (error) {
    if (error instanceof OperatorRefusalError) {
      return undefined;
    }
    throw error;
  }
}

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

export function retainCronControlSource<T extends CronSourceCapture>(params: {
  job: CronStoredJob;
  patch: CronJobPatch;
  capture: T;
  context: GatewayRequestContext;
}): T & Pick<CronSourceCapture, "assertOperatorSourceCurrent"> {
  const previous = params.job.operatorSource;
  const fresh = params.capture.operatorSource;
  if (!previous) {
    return params.capture;
  }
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
  const participantControl = controlOnly && previous.source.snapshot.participationCeiling;
  if (
    !participantControl &&
    (!fresh ||
      (previous.source.kind !== "gateway" && !previous.source.snapshot.openclawIdPrincipal))
  ) {
    return params.capture;
  }
  const sameRequester =
    !participantControl && previous.source.snapshot.profileId === fresh?.snapshot.profileId;
  const sameDevice = isSameOpenClawIdTunnelPrincipal(
    previous.source.snapshot.openclawIdPrincipal,
    fresh?.snapshot.openclawIdPrincipal,
  );
  if (sameRequester && !controlOnly) {
    return params.capture;
  }
  if (fresh && sameRequester && sameDevice) {
    const scopes = intersectOperatorScopes(fresh.snapshot.scopes, previous.source.snapshot.scopes);
    return {
      ...params.capture,
      operatorSource: freezeJsonSnapshot({
        ...fresh,
        snapshot: {
          ...fresh.snapshot,
          scopes,
          modelPolicy: previous.source.snapshot.modelPolicy,
          localOperator: previous.source.snapshot.localOperator && fresh.snapshot.localOperator,
          ...(fresh.snapshot.sourceIngress !== "principal"
            ? {
                automationAdmin:
                  hasAutomationAdminDelegation(previous.source.snapshot) &&
                  hasAutomationAdminDelegation(fresh.snapshot) &&
                  operatorScopeSatisfied("operator.admin", scopes),
              }
            : {}),
          controlUiAdmin:
            previous.source.snapshot.controlUiAdmin &&
            fresh.snapshot.controlUiAdmin &&
            operatorScopeSatisfied("operator.admin", scopes),
        },
      }),
      assertOperatorSourceCurrent: () => {
        if (
          !isDeepStrictEqual(params.context.cron.getJob(params.job.id)?.operatorSource, previous)
        ) {
          throw new Error("The automation's standing scope changed during the control edit.");
        }
      },
    };
  }
  if (!controlOnly) {
    throw new TypeError(
      "Changing this automation's execution requires its original requester or explicit ownership reauthorization.",
    );
  }
  return {
    ...params.capture,
    operatorSource: previous.source,
    assertOperatorSourceCurrent: () => {
      if (!isDeepStrictEqual(params.context.cron.getJob(params.job.id)?.operatorSource, previous)) {
        throw new Error("The automation's original source changed during the control edit.");
      }
    },
  };
}
