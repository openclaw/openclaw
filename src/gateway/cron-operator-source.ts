import { isDeepStrictEqual } from "node:util";
import type { createHeadlessDeadlineScope } from "../agents/code-mode-headless.js";
import { noteActiveCronJobOperator } from "../cron/active-jobs.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { CronCompletionDeliveryFence } from "../cron/delivery-attempt-fence.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import { CronHumanOwnerUnavailableError, isCronScriptClonerSource } from "../cron/human-owner.js";
import { CronOperatorSourceError } from "../cron/operator-source-error.js";
import { retainCronOperatorSource } from "../cron/operator-source-retention.js";
import { resolveCronOperatorExecutionRevision } from "../cron/service/jobs-tool-policy.js";
import { isCronOperatorSourceParent } from "../cron/session-target.js";
import type { CronStoredJob } from "../cron/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { isOpenClawIdEnabled } from "../shared/openclaw-id-policy.js";
import { readResidentUserProfileId } from "../state/user-profile-list.js";
import { assertProfileSignInRemains } from "./operator-admission.js";
import {
  GatewaySecretChangedRefusal,
  OperatorRefusalError,
  operatorRefusalText,
} from "./operator-refusal.js";
import { decodeGatewayOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import type {
  OperatorRunRecoverySnapshot,
  RestartRecoveryOperatorSource,
} from "./operator-run-recovery-source.codec.js";
import {
  restoreScheduledAutomationOperator,
  type RestoredGatewayOperatorAuthority,
} from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export async function restoreCronOperatorSource(params: {
  job: CronStoredJob;
  context?: GatewayRequestContext;
  target?: { agentId: string; sessionKey: string };
  signal?: AbortSignal;
  executionHost?: "gateway";
  deliveryAttemptFence: CronCompletionDeliveryFence | null;
  sourceGuard?: () => void;
}) {
  if (params.job.openClawIdSuspension) {
    throw new CronOperatorSourceError("Reauthorize this automation after the OpenClaw ID reset.");
  }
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
        current.openClawIdSuspension ||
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
    noteActiveCronJobOperator(params.job.id, operator.authority.profileId);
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

export async function assertCronOwnerSignIn(
  job: CronStoredJob,
  context: GatewayRequestContext | undefined,
): Promise<void> {
  const requester = job.operatorSource ? undefined : resolveScheduledRequester(job);
  if (!context || requester?.kind !== "profile") {
    return;
  }
  try {
    await assertProfileSignInRemains(requester.profileId, context);
  } catch (error) {
    if (isOperatorAuthorityUnavailable(error)) {
      throw new CronHumanOwnerUnavailableError("access-check-unavailable", true);
    }
    if (error instanceof OperatorRefusalError) {
      throw new CronHumanOwnerUnavailableError(error.refusal);
    }
    throw error;
  }
}

export async function readCronSourceRefusal(params: {
  snapshot: OperatorRunRecoverySnapshot;
  context: GatewayRequestContext;
  assertCurrent: () => void;
}): Promise<OperatorRefusalError | undefined> {
  try {
    const restored = await restoreScheduledAutomationOperator({
      source: { kind: "gateway", snapshot: params.snapshot },
      context: params.context,
      assertCurrent: params.assertCurrent,
    });
    restored.release();
    return undefined;
  } catch (error) {
    if (error instanceof OperatorRefusalError) {
      return error;
    }
    throw error;
  }
}

export async function cronDeviceSignInEnded(
  params: Parameters<typeof readCronSourceRefusal>[0],
): Promise<boolean> {
  const refusal = await readCronSourceRefusal(params);
  if (refusal && refusal.refusal !== "sign-in-ended") {
    throw refusal;
  }
  return refusal !== undefined;
}

export async function cronGatewaySecretChanged(
  params: Parameters<typeof readCronSourceRefusal>[0],
): Promise<boolean> {
  return (await readCronSourceRefusal(params)) instanceof GatewaySecretChangedRefusal;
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
  operatorSourceCaller?: CronStoredJob["owner"];
  directGatewayCapture?: boolean;
  usesStandingAuthority?: true;
  assertOperatorSourceCurrent?: () => void;
  disposeOperatorSource?: () => void;
};

export function retainCronControlSource<T extends CronSourceCapture>(params: {
  job: CronStoredJob;
  executionChanged: boolean;
  ownerDeviceAction?: "control" | "replace";
  renewSignIn?: boolean;
  capture: T;
  context: GatewayRequestContext;
}): T & Pick<CronSourceCapture, "assertOperatorSourceCurrent" | "usesStandingAuthority"> {
  const previous = params.job.operatorSource;
  const retained = retainCronOperatorSource({
    job: params.job,
    currentExecutionRevision: resolveCronOperatorExecutionRevision(params.job),
    executionChanged: params.executionChanged,
    fresh: params.capture.operatorSource,
    operatorSourceCaller: params.capture.operatorSourceCaller,
    openClawIdEnabled: isOpenClawIdEnabled(params.context.getRuntimeConfig().gateway?.openclawId),
    resolveProfileId: readResidentUserProfileId,
    ownerDeviceAction: params.ownerDeviceAction,
    renewSignIn: params.renewSignIn,
  });
  if (retained.retention === "fresh") {
    return params.capture;
  }
  return {
    ...params.capture,
    usesStandingAuthority: true,
    operatorSource: retained.operatorSource,
    directGatewayCapture:
      retained.retention === "original"
        ? previous?.directGatewayCapture
        : params.capture.directGatewayCapture,
    assertOperatorSourceCurrent: () => {
      if (!isDeepStrictEqual(params.context.cron.getJob(params.job.id)?.operatorSource, previous)) {
        throw new Error(
          retained.retention === "narrowed"
            ? "The automation's standing scope changed during the control edit."
            : "The automation's original source changed during the control edit.",
        );
      }
    },
  };
}
