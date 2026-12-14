import { isDeepStrictEqual } from "node:util";
import type { createHeadlessDeadlineScope } from "../agents/code-mode-headless.js";
import { intersectParticipationCeilings } from "../agents/participation-ceiling.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { CronCompletionDeliveryFence } from "../cron/delivery-attempt-fence.js";
import { isCronScriptClonerSource } from "../cron/human-owner.js";
import { CronOperatorSourceError } from "../cron/operator-source-error.js";
import {
  cronJobControlInputsEqual,
  resolveCronOperatorExecutionRevision,
} from "../cron/service/jobs-tool-policy.js";
import { isCronOperatorSourceParent } from "../cron/session-target.js";
import type { CronStoredJob } from "../cron/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import { extractErrorCode } from "../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  operatorScopeSatisfied,
  intersectOperatorScopes,
} from "../shared/operator-scope-compat.js";
import { isSameOpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";
import {
  OperatorRefusalError,
  operatorRefusalText,
  operatorRefusalTypeError,
} from "./operator-refusal.js";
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
import { SessionParticipationUnavailableError } from "./session-mutation-authorization-error.js";

type CronOperatorSourceRestoreParams = {
  job: CronStoredJob;
  context?: GatewayRequestContext;
  target?: { agentId: string; sessionKey: string };
  signal?: AbortSignal;
  executionHost?: "gateway";
  deliveryAttemptFence: CronCompletionDeliveryFence | null;
  sourceGuard?: () => void;
};

function operatorSourceExecutionHost(job: CronStoredJob): "gateway" | undefined {
  return job.payload.kind === "command" || job.schedule.kind === "on-exit" ? "gateway" : undefined;
}

function requiredStartScope(job: CronStoredJob): "operator.write" | undefined {
  return operatorSourceExecutionHost(job) || job.schedule.kind === "stream"
    ? "operator.write"
    : undefined;
}

export async function restoreCronOperatorSource(params: CronOperatorSourceRestoreParams) {
  return restoreCronOperatorSourceForOperation(params, "run");
}

export async function assertCronOperatorSourceCanResume(
  params: Pick<CronOperatorSourceRestoreParams, "job" | "context" | "signal" | "sourceGuard"> & {
    renewedSource?: RestartRecoveryOperatorSource;
    editorProfileId?: string;
  },
) {
  try {
    const executionHost = operatorSourceExecutionHost(params.job);
    let operator: RestoredGatewayOperatorAuthority | undefined;
    if (params.renewedSource) {
      if (
        !params.renewedSource.snapshot.participationCeiling &&
        !(params.job.enabled && executionHost)
      ) {
        return;
      }
      const context =
        params.context ?? getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext?.();
      const sourceGuard = params.sourceGuard;
      if (!context || !sourceGuard) {
        throw new Error("Scheduled operator continuation requires its live Gateway operation");
      }
      operator = await restoreScheduledAutomationOperator({
        executionHost,
        agentId: params.renewedSource.agentId,
        source: { kind: "gateway", snapshot: params.renewedSource.snapshot },
        context,
        requiredStartScope: requiredStartScope(params.job),
        assertCurrent: () => {
          params.signal?.throwIfAborted();
          if (context.resolveGatewayContext?.() !== context) {
            throw new Error("Scheduled operator continuation requires its live Gateway operation");
          }
          sourceGuard();
        },
      });
    } else {
      operator = await restoreCronOperatorSourceForOperation(
        { ...params, executionHost, deliveryAttemptFence: null },
        "resume",
      );
    }
    if (!operator) {
      throw operatorRefusalTypeError("automation-edit-sign-in", "change this automation");
    }
    operator.release();
  } catch (error) {
    if (
      error instanceof CronOperatorSourceError ||
      (params.renewedSource &&
        !isOperatorAuthorityUnavailable(error) &&
        !(error instanceof GatewayDispatchUnavailableError && error.retryable) &&
        !params.signal?.aborted &&
        !isAbortError(error))
    ) {
      const cause = error instanceof CronOperatorSourceError ? error.cause : error;
      if (cause instanceof TypeError && extractErrorCode(cause) === "automation-agent-mismatch") {
        throw cause;
      }
      if (
        cause instanceof OperatorRefusalError &&
        cause.refusal === "automation-host-sandbox-required"
      ) {
        throw operatorRefusalTypeError(cause.refusal, "change this automation");
      }
      const source = params.renewedSource ?? params.job.operatorSource?.source;
      if (
        params.editorProfileId &&
        source?.snapshot.participationCeiling?.profileId === params.editorProfileId &&
        (cause instanceof SessionParticipationUnavailableError ||
          (cause instanceof OperatorRefusalError && cause.refusal === "invitation-ended"))
      ) {
        throw operatorRefusalTypeError("invitation-ended", "change this automation");
      }
      throw operatorRefusalTypeError("automation-edit-sign-in", "change this automation");
    }
    throw error;
  }
}

async function restoreCronOperatorSourceForOperation(
  params: CronOperatorSourceRestoreParams,
  operation: "run" | "resume",
) {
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
        ((operation === "run" && (!current.enabled || current.state.autoDisabled)) ||
          !isCronScriptClonerSource(current, source))
      ) {
        throw new Error(
          operatorRefusalText("automation-script-source-required", "run this script"),
        );
      }
      const policy = current?.scheduledToolPolicy;
      const definitionChanged =
        context.resolveGatewayContext?.() !== context ||
        !current ||
        current.operatorSource?.executionRevision !== resolveCronOperatorExecutionRevision(current);
      const agentId = definitionChanged
        ? undefined
        : tryResolveCronJobEffectiveAgentId(current, context.cron.getDefaultAgentId());
      if (operation === "resume" && agentId && agentId !== source.agentId) {
        throw operatorRefusalTypeError("automation-agent-mismatch", "change this automation");
      }
      if (
        definitionChanged ||
        agentId !== source.agentId ||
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
      requiredStartScope: requiredStartScope(params.job),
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
  sourceConversation?: CronStoredJob["sourceConversation"];
  assertOperatorSourceCurrent?: () => void;
  disposeOperatorSource?: () => void;
};

export function retainCronControlSource<T extends CronSourceCapture>(params: {
  job: CronStoredJob;
  nextJob: CronStoredJob;
  capture: T;
  context: GatewayRequestContext;
}): T & Pick<CronSourceCapture, "assertOperatorSourceCurrent"> {
  const previous = params.job.operatorSource;
  const fresh = params.capture.operatorSource;
  if (
    !previous ||
    (params.job.ownerTransferPending &&
      fresh?.kind === "gateway" &&
      fresh.snapshot.profileId === params.job.ownerProfileId)
  ) {
    return params.capture;
  }
  const controlOnly = cronJobControlInputsEqual(params.job, params.nextJob);
  if (
    controlOnly &&
    params.job.requiresOperatorSource &&
    fresh &&
    !isCronScriptClonerSource(params.nextJob, fresh)
  ) {
    return params.capture;
  }
  if (
    !controlOnly &&
    previous.source.kind !== "gateway" &&
    (!fresh || !previous.source.snapshot.openclawIdPrincipal)
  ) {
    return params.capture;
  }
  const sameRequester = previous.source.snapshot.profileId === fresh?.snapshot.profileId;
  const sameDevice =
    isDeepStrictEqual(previous.source.snapshot.device, fresh?.snapshot.device) &&
    isSameOpenClawIdTunnelPrincipal(
      previous.source.snapshot.openclawIdPrincipal,
      fresh?.snapshot.openclawIdPrincipal,
    );
  if (sameRequester && !controlOnly) {
    return params.capture;
  }
  const scopes =
    fresh && sameRequester && sameDevice
      ? intersectOperatorScopes(fresh.snapshot.scopes, previous.source.snapshot.scopes)
      : undefined;
  const required = requiredStartScope(params.nextJob);
  if (fresh && scopes && (!required || operatorScopeSatisfied(required, scopes))) {
    const participationCeiling = intersectParticipationCeilings(
      previous.source.snapshot.participationCeiling,
      fresh.snapshot.participationCeiling,
    );
    return {
      ...params.capture,
      sourceConversation:
        params.capture.sourceConversation?.sessionKey === params.job.sourceConversation?.sessionKey
          ? params.capture.sourceConversation
          : params.job.sourceConversation,
      operatorSource: decodeGatewayOperatorRecoverySource({
        ...previous.source,
        snapshot: {
          ...fresh.snapshot,
          ...(participationCeiling ? { version: 2, participationCeiling } : {}),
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
    if (!fresh) {
      throw operatorRefusalTypeError("automation-edit-sign-in", "change this automation");
    }
    throw new TypeError(
      "Changing this automation's execution requires its original requester or explicit ownership reauthorization.",
    );
  }
  return {
    ...params.capture,
    operatorSource: previous.source,
    sourceConversation: params.job.sourceConversation,
    assertOperatorSourceCurrent: () => {
      if (!isDeepStrictEqual(params.context.cron.getJob(params.job.id)?.operatorSource, previous)) {
        throw new Error("The automation's original source changed during the control edit.");
      }
    },
  };
}
