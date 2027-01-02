import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { projectChatErrorDetail } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { classifyOAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { resolveCompactionRecoveryLifecycleError } from "../../agents/compaction-recovery-lifecycle-error.js";
import { renderAgentHarnessPreflightUserMessage } from "../../agents/embedded-agent-helpers/user-facing-text.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import {
  renderStorageFailureSummary,
  SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE,
} from "../../agents/failover/assistant-request-failure-copy.js";
import {
  AUTH_PROFILE_COOLDOWN_ERROR_CODE,
  getFailoverErrorCode,
  isFailoverError,
} from "../../agents/failover/error.js";
import { isPlainRequestAbort } from "../../agents/failover/message-patterns.js";
import { classifySpecificProviderAccessFailure } from "../../agents/failover/provider-access-failure.js";
import { renderFailoverCodeUserCopy } from "../../agents/failover/user-copy.js";
import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessRuntimeUpdateRequiredError,
} from "../../agents/harness/errors.js";
import { isProviderAuthError } from "../../agents/model-auth-runtime-shared.js";
import { CUT_OFF_SUMMARY_NOTICE_TEXT, isSilentModelNotice } from "../../agents/reply-completion.js";
import { AGENT_RUN_RESTART_ABORT_STOP_REASON } from "../../agents/run-termination.js";
import { captureAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { SessionReplayAdmissionConflictError } from "../../config/sessions/work-start-error.js";
import { resolveCronRateLimitResetAt } from "../../cron/rate-limit-reset.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { readProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import {
  extractErrorHttpStatus,
  isPublicProviderFailureCode,
  resolveSettledProviderRefusalNotice,
} from "../../shared/assistant-error-format.js";
import { buildProviderLoginRecovery } from "../provider-login-recovery.js";
import { endsResultRetries } from "./result-retry-policy.js";

export type AgentLifecycleTerminalBackstop = {
  beginAttempt: () => void;
  replaceAttemptTerminal: () => void;
  capture: AgentLifecycleTerminalBackstop["emit"];
  emit: (
    phase: "end" | "error",
    resultOrError: unknown,
    extraData?: Record<string, unknown>,
  ) => void;
  getDeferredError: () => string | undefined;
  hasDeferredErrorObservation: () => boolean;
  getDeferredErrorObservation: (
    metadata?: Record<string, unknown>,
  ) => ReturnType<typeof projectChatErrorDetail>;
  note: (evt: { stream: string; data: Record<string, unknown> }) => void;
};

type PendingLifecycleTerminal = {
  kind: "pending";
  deferredError?: string;
  metadata: Record<string, unknown>;
};

type LifecycleTerminalState =
  | PendingLifecycleTerminal
  | { kind: "captured"; event: Parameters<typeof emitAgentEvent>[0] }
  | { kind: "emitted" };

const DEFERRED_TERMINAL_METADATA_KEYS = [
  "stopReason",
  "yielded",
  "timeoutPhase",
  "executionStarted",
  "providerStarted",
  "aborted",
  "livenessState",
  "replayInvalid",
  "errorObservation",
  "suppressErrorNotice",
  "assistantTranscriptIdempotencyKey",
] as const;

function pickLifecycleTerminalMetadata(meta: unknown): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  if (!meta || typeof meta !== "object") {
    return metadata;
  }
  const record = meta as Record<string, unknown>;
  for (const key of DEFERRED_TERMINAL_METADATA_KEYS) {
    if (Object.hasOwn(record, key)) {
      metadata[key] = record[key];
    }
  }
  return metadata;
}

export function resolveAgentLifecycleTerminalMetadata(
  meta: EmbeddedAgentRunResult["meta"],
  terminal?: Pick<AgentLifecycleTerminalBackstop, "hasDeferredErrorObservation">,
  metadata = pickLifecycleTerminalMetadata(meta),
): Record<string, unknown> {
  const { error, agentMeta } = meta;
  if (
    meta.replayInvalid !== true ||
    error?.kind !== "incomplete_turn" ||
    error.reason !== "rate_limit" ||
    error.rateLimitResetAt === undefined ||
    !agentMeta ||
    terminal?.hasDeferredErrorObservation() ||
    Object.hasOwn(metadata, "errorObservation")
  ) {
    return metadata;
  }
  const observation = projectChatErrorDetail({
    provider: agentMeta.provider,
    model: agentMeta.model,
    failoverReason: error.reason,
    rateLimitResetAt: error.rateLimitResetAt,
  });
  return observation?.provider && observation.rateLimitResetAt
    ? { ...metadata, errorObservation: observation }
    : metadata;
}

export function resolveDeferredLifecycleTerminal(
  result: Pick<EmbeddedAgentRunResult, "meta">,
  terminal:
    | Pick<AgentLifecycleTerminalBackstop, "getDeferredError" | "hasDeferredErrorObservation">
    | undefined,
  selectedFallback: string | undefined,
  metadata: Record<string, unknown> = pickLifecycleTerminalMetadata(result.meta),
): { error: string | undefined; metadata: Record<string, unknown> } {
  const deferredError = terminal?.getDeferredError();
  const recoveryError = resolveCompactionRecoveryLifecycleError(result, deferredError);
  const selectedError = deferredError ?? selectedFallback;
  if (recoveryError) {
    return {
      error: recoveryError,
      metadata: { ...metadata, errorNotice: recoveryError, errorObservation: undefined },
    };
  }
  const { error, stopReason } = result.meta;
  const notice = error?.notice;
  if (notice && isSilentModelNotice(notice)) {
    return { error: notice, metadata: { ...metadata, errorNotice: notice, summaryAsTitle: true } };
  }
  if (
    selectedError === undefined &&
    stopReason === "length" &&
    error?.kind === "incomplete_turn" &&
    error.notice === undefined &&
    error.message === CUT_OFF_SUMMARY_NOTICE_TEXT
  ) {
    return {
      error: CUT_OFF_SUMMARY_NOTICE_TEXT,
      metadata: { ...metadata, errorNotice: CUT_OFF_SUMMARY_NOTICE_TEXT, summaryAsTitle: true },
    };
  }
  if (selectedError && error?.reason === "format" && error.notice?.startsWith(selectedError)) {
    return {
      error: error.notice,
      metadata: { ...metadata, errorNotice: error.notice, summaryAsTitle: true },
    };
  }
  return {
    error: resolveSettledProviderRefusalNotice(error?.message, selectedError) ?? selectedError,
    metadata: resolveAgentLifecycleTerminalMetadata(result.meta, terminal, metadata),
  };
}

export function createAgentLifecycleTerminalBackstop(params: {
  runId: string;
  sessionKey?: string;
  startedAt?: number | null;
  getLifecycleGeneration: () => string;
  onTerminalEvent?: (event: Parameters<typeof emitAgentEvent>[0]) => void;
  suppressErrorNotice?: boolean;
  resolveTerminationFields: (error?: unknown) => {
    aborted?: true;
    stopReason?: string;
    timeoutPhase?: string;
  };
}): AgentLifecycleTerminalBackstop {
  const workspaceReadiness = captureAgentWorkspaceReadiness(params.sessionKey);
  let state: LifecycleTerminalState = { kind: "pending", metadata: {} };
  let startedAt = params.startedAt === undefined ? Date.now() : params.startedAt;
  let observedBackendStart = false;
  const beginAttempt = () => {
    if (state.kind !== "emitted") {
      observedBackendStart = false;
      state = { kind: "pending", metadata: {} };
    }
  };

  const note = (evt: { stream: string; data: Record<string, unknown> }) => {
    if (state.kind === "emitted" || evt.stream !== "lifecycle") {
      return;
    }
    const phase = readStringValue(evt.data.phase);
    if (phase === "start") {
      beginAttempt();
      observedBackendStart = true;
      if (typeof evt.data.startedAt === "number") {
        startedAt = evt.data.startedAt;
      }
    }
    if (phase === "finishing" && state.kind === "pending") {
      state.deferredError = readStringValue(evt.data.error) ?? state.deferredError;
      Object.assign(state.metadata, pickLifecycleTerminalMetadata(evt.data));
    }
    if (phase === "end" || phase === "error") {
      state = { kind: "emitted" };
    }
  };

  const prepareTerminal = (
    pending: PendingLifecycleTerminal,
    phase: "end" | "error",
    resultOrError: unknown,
    extraData?: Record<string, unknown>,
  ): Parameters<typeof emitAgentEvent>[0] => {
    const workspaceFailure = workspaceReadiness?.getFailure?.();
    const terminalPhase = workspaceFailure ? "error" : phase;
    const terminalValue = workspaceFailure ?? resultOrError;
    const terminationFields: ReturnType<typeof params.resolveTerminationFields> = workspaceFailure
      ? {}
      : params.resolveTerminationFields(terminalPhase === "error" ? terminalValue : undefined);
    const restartAbort = terminationFields.stopReason === AGENT_RUN_RESTART_ABORT_STOP_REASON;
    const data: Record<string, unknown> = {
      ...(workspaceFailure ? {} : pending.metadata),
      phase: restartAbort ? "end" : terminalPhase,
      endedAt: Date.now(),
      ...(startedAt !== null ? { startedAt } : {}),
    };
    if (restartAbort) {
      data.aborted = true;
      data.stopReason = AGENT_RUN_RESTART_ABORT_STOP_REASON;
    } else if (terminalPhase === "error") {
      const oauthFailure = classifyOAuthRefreshFailureError(terminalValue);
      data.error =
        renderStorageFailureSummary(classifyGatewayStorageFailure(terminalValue)) ??
        renderAgentHarnessPreflightUserMessage(terminalValue) ??
        renderFailoverCodeUserCopy(
          getFailoverErrorCode(terminalValue),
          isFailoverError(terminalValue) ? terminalValue.reason : undefined,
        ) ??
        (oauthFailure?.summary ? `⚠️ ${oauthFailure.summary}` : undefined) ??
        formatErrorMessage(terminalValue);
      if (oauthFailure?.summary) {
        data.errorObservation = {
          ...(oauthFailure.provider ? { provider: oauthFailure.provider } : {}),
          ...(oauthFailure.reason ? { failoverReason: oauthFailure.reason } : {}),
          providerRuntimeFailureKind: "auth_refresh",
          ...(oauthFailure.errorType ? { providerErrorType: oauthFailure.errorType } : {}),
          ...(oauthFailure.status ? { httpStatus: oauthFailure.status } : {}),
        };
      } else if (
        isProviderAuthError(terminalValue) &&
        buildProviderLoginRecovery({
          provider: terminalValue.provider,
          providerAuthFailure: readProviderAuthFailure(terminalValue),
        })
      ) {
        data.errorObservation = { provider: terminalValue.provider, failoverReason: "auth" };
      } else if (
        isFailoverError(terminalValue) &&
        terminalValue.code === AUTH_PROFILE_COOLDOWN_ERROR_CODE &&
        terminalValue.provider &&
        !terminalValue.attempts?.length
      ) {
        data.errorObservation = projectChatErrorDetail({
          provider: terminalValue.provider,
          model: terminalValue.model,
          failoverReason: terminalValue.reason,
          rateLimitResetAt: terminalValue.rateLimitResetAt,
        });
      } else if (terminalValue instanceof AgentHarnessModelRequestPolicyError) {
        data.errorObservation = {
          ...(isRecord(data.errorObservation) ? data.errorObservation : {}),
          providerErrorCode: terminalValue.code,
          httpStatus: terminalValue.status,
        };
      } else if (terminalValue instanceof AgentHarnessRuntimeUpdateRequiredError) {
        data.errorObservation = {
          ...(isRecord(data.errorObservation) ? data.errorObservation : {}),
          providerErrorCode: terminalValue.code,
        };
      } else if (
        isFailoverError(terminalValue) &&
        !terminalValue.attempts?.length &&
        !renderFailoverCodeUserCopy(terminalValue.code, terminalValue.reason)
      ) {
        const { provider, model, reason, rawError, code, rateLimitResetAt } = terminalValue;
        const observed = projectChatErrorDetail(data.errorObservation);
        // Keep the embedded deadline for the same route. A typed throw for a
        // different rate-limited route cannot inherit timing from that attempt.
        if (
          !observed ||
          (reason === "rate_limit" && observed.failoverReason === reason && provider && model)
        ) {
          const sameRoute =
            observed?.provider === provider && observed?.model === model ? observed : undefined;
          const httpStatus = terminalValue.status ?? extractErrorHttpStatus(rawError ?? "")?.code;
          data.errorObservation = projectChatErrorDetail({
            ...sameRoute,
            provider,
            model,
            failoverReason: reason,
            ...(reason === "timeout" &&
              httpStatus === undefined &&
              !terminalValue.timeout &&
              isPlainRequestAbort(rawError, code) && { providerRuntimeFailureKind: "interrupted" }),
            httpStatus: sameRoute?.httpStatus ?? httpStatus,
            rateLimitResetAt: sameRoute?.rateLimitResetAt ?? rateLimitResetAt,
            // Classify the underlying provider evidence, not the finished error text.
            providerErrorCode:
              sameRoute?.providerErrorCode ??
              (isPublicProviderFailureCode(code)
                ? code
                : classifySpecificProviderAccessFailure({
                    message: rawError,
                    code,
                    status: httpStatus,
                  })),
          });
        }
      }
      Object.assign(data, terminationFields);
    } else {
      const meta =
        terminalValue && typeof terminalValue === "object" && "meta" in terminalValue
          ? (terminalValue as { meta?: Record<string, unknown> }).meta
          : undefined;
      Object.assign(data, pickLifecycleTerminalMetadata(meta));
      if (terminationFields.aborted === true) {
        data.aborted = true;
      }
      if (terminationFields.stopReason && !readStringValue(data.stopReason)) {
        data.stopReason = terminationFields.stopReason;
      }
    }
    if (!workspaceFailure) {
      Object.assign(data, extraData);
      if (
        restartAbort &&
        (data.stopReason === "error" || data.stopReason === AGENT_RUN_RESTART_ABORT_STOP_REASON)
      ) {
        data.stopReason = AGENT_RUN_RESTART_ABORT_STOP_REASON;
        delete data.livenessState;
      }
      if (
        terminalPhase === "error" &&
        isFailoverError(terminalValue) &&
        terminalValue.attempts?.length &&
        terminalValue.reason === "rate_limit"
      ) {
        const observation = projectChatErrorDetail(data.errorObservation);
        const rateLimitResetAt = resolveCronRateLimitResetAt(terminalValue);
        if (
          rateLimitResetAt !== undefined &&
          (!observation || observation.failoverReason === "rate_limit")
        ) {
          data.errorObservation = projectChatErrorDetail({
            ...observation,
            provider: observation?.provider ?? terminalValue.provider,
            failoverReason: terminalValue.reason,
            rateLimitResetAt,
          });
        }
      }
      if (
        !observedBackendStart &&
        terminationFields.stopReason === "aborted" &&
        data.stopReason === "aborted"
      ) {
        data.executionStarted ??= false;
      }
      if (observedBackendStart && data.stopReason === AGENT_RUN_RESTART_ABORT_STOP_REASON) {
        data.executionStarted ??= true;
      }
    }
    const replayAdmissionConflict =
      data.phase === "error" &&
      data.aborted !== true &&
      terminalValue instanceof SessionReplayAdmissionConflictError;
    if (replayAdmissionConflict) {
      data.error = SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE;
      data.errorNotice = SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE;
      data.summaryAsTitle = true;
    }
    return {
      runId: params.runId,
      lifecycleGeneration: params.getLifecycleGeneration(),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      stream: "lifecycle",
      data,
      ...(replayAdmissionConflict ? { replayAdmissionConflict: true } : {}),
    };
  };

  const capture: AgentLifecycleTerminalBackstop["capture"] = (phase, resultOrError, extraData) => {
    if (state.kind === "pending") {
      const event = prepareTerminal(state, phase, resultOrError, extraData);
      state = { kind: "captured", event };
    }
  };
  const emit: AgentLifecycleTerminalBackstop["emit"] = (phase, resultOrError, extraData) => {
    const current = state;
    if (current.kind === "emitted") {
      return;
    }
    state = { kind: "emitted" };
    const event =
      current.kind === "captured"
        ? current.event
        : prepareTerminal(current, phase, resultOrError, extraData);
    const settled = {
      ...event,
      data: {
        ...event.data,
        executionSettled: true,
        ...(params.suppressErrorNotice &&
        event.data.phase === "error" &&
        !endsResultRetries(asOptionalRecord(event.data.errorObservation)?.failoverReason)
          ? { suppressErrorNotice: true }
          : {}),
      },
    };
    emitAgentEvent(settled);
    params.onTerminalEvent?.(settled);
  };

  return {
    beginAttempt,
    replaceAttemptTerminal: beginAttempt,
    capture,
    emit,
    getDeferredError: () => (state.kind === "pending" ? state.deferredError : undefined),
    hasDeferredErrorObservation: () =>
      state.kind === "pending" && Object.hasOwn(state.metadata, "errorObservation"),
    getDeferredErrorObservation: (metadata) =>
      projectChatErrorDetail(
        metadata && Object.hasOwn(metadata, "errorObservation")
          ? metadata.errorObservation
          : state.kind === "pending"
            ? state.metadata.errorObservation
            : state.kind === "captured"
              ? state.event.data.errorObservation
              : undefined,
      ),
    note,
  };
}
