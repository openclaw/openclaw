import { expectDefined } from "@openclaw/normalization-core";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { AgentRunTerminalNoticeError } from "../../agents/agent-run-terminal-notice-error.js";
import {
  buildOAuthRefreshFailureLoginCommand,
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
} from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { CliCredentialRemovedError } from "../../agents/cli-runner/auth-profile-preparation-error.js";
import { sanitizeUserFacingText } from "../../agents/embedded-agent-helpers/sanitize-user-facing-text.js";
import {
  renderAgentHarnessPreflightUserMessage,
  renderUserFacingText,
} from "../../agents/embedded-agent-helpers/user-facing-text.js";
import { classifyCompactionReason } from "../../agents/embedded-agent-runner/compact-reasons.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import {
  describeFailoverError,
  FailoverError,
  findCliTerminalStopError,
  findCliTimeoutError,
  isFailoverError,
  isNonProviderRuntimeCoordinationError,
} from "../../agents/failover-error.js";
import {
  renderAssistantRequestFailureCopy,
  renderRuntimeCoordinationFailureCopy,
  renderSandboxMountTimeoutCopy,
} from "../../agents/failover/assistant-request-failure-copy.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../../agents/failover/error.js";
import {
  ContextPreparationTimeoutError,
  findLocalWorkerTaskFailure,
} from "../../agents/failover/local-preparation-error.js";
import {
  isPeriodicUsageLimitErrorMessage,
  resolveExecutionApprovalFailureMessage,
} from "../../agents/failover/message-patterns.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import {
  GENERIC_EXTERNAL_RUN_FAILURE_TEXT,
  renderAuthProfileFailoverCopy,
  renderBillingReplyCopy,
  renderCliTimeoutReplyCopy,
  renderCodexAppServerFailureCopy,
  renderControlUiAgentFailureCopy,
  renderFailoverCodeUserCopy,
  renderMissingApiKeyReplyCopy,
  renderRateLimitOrOverloadedCopy,
  renderRateLimitReplyCopy,
  type ReplyFallbackAttempt,
} from "../../agents/failover/user-copy.js";
import {
  AgentHarnessToolPolicyError,
  isAgentHarnessPreflightError,
} from "../../agents/harness/errors.js";
import { isProviderAuthError } from "../../agents/model-auth-runtime-shared.js";
import {
  createMissingReplyNotice,
  isRequiredReplyExpectation,
  isSyntheticSourceReplyTurn,
  MISSING_REPLY_NOTICE_TEXT,
  resolveReplyExpectation,
  shouldDeliverMissingReplyNotice,
  type ReplyExpectation,
} from "../../agents/reply-completion.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { readErrorUserMessage } from "../../infra/error-diagnostics.js";
import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  readErrorCauses,
} from "../../infra/errors.js";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { readProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import {
  MANUAL_RUN_FAILURE_RECOVERY,
  projectSessionRunFailurePresentation,
} from "../../sessions/session-run-error-presentation.js";
import {
  isProviderRefusalNoticeText,
  resolveSettledProviderRefusalNotice,
} from "../../shared/assistant-error-format.js";
import { formatInlineCodeSpan } from "../../shared/markdown-code.js";
import { hasLongProviderRateLimitWait } from "../../shared/provider-failure-notice.js";
import {
  formatRunFailurePresentationText,
  readRunFailurePresentation,
  RUN_FAILURE_FALLBACK_SUMMARY,
  type RunFailurePresentation,
} from "../../shared/run-failure-notice.js";
import { SkillResourceDeliveryLimitError } from "../../skills/runtime/resource-delivery-error.js";
import { buildProviderLoginRecovery } from "../provider-login-recovery.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  hasReplyPayloadSpeechContent,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import type { VerboseLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import {
  appendAudienceFailureDetail,
  isNonDirectConversationContext,
  resolveSharedProviderFailureText,
  type ReplyFailureAudience,
} from "./agent-runner-failure-audience.js";

type ReplyFailoverFacts = ReturnType<typeof resolveReplyFailoverFacts>;

function readFallbackAttempts(error: unknown): readonly ReplyFallbackAttempt[] {
  return isFailoverError(error) && Array.isArray(error.attempts) ? error.attempts : [];
}

export function resolveReplyFailureSummary(params: {
  error: unknown;
  message: string;
  facts: ReplyFailoverFacts;
  attempts?: readonly ReplyFallbackAttempt[];
  config?: OpenClawConfig;
}):
  | {
      kind: "billing" | "rate_limit" | "overloaded";
      text: string;
      presentation?: RunFailurePresentation;
    }
  | undefined {
  const attempts = params.attempts;
  let kind = params.facts.reason;
  if (attempts?.length) {
    if (attempts.some((attempt) => attempt.reason === "billing")) {
      kind = "billing";
    } else if (attempts.every((attempt) => attempt.reason === "overloaded")) {
      kind = "overloaded";
    } else {
      kind = attempts.every(
        (attempt) => attempt.reason === "rate_limit" || attempt.reason === "overloaded",
      )
        ? "rate_limit"
        : undefined;
    }
  }
  if (kind !== "billing" && kind !== "rate_limit" && kind !== "overloaded") {
    return undefined;
  }
  const failoverError = isFailoverError(params.error) ? params.error : undefined;
  if (
    kind === "rate_limit" &&
    (params.facts.rateLimitRetriesExhausted ?? attempts?.at(-1)?.rateLimitRetriesExhausted) === 0
  ) {
    const presentation = MANUAL_RUN_FAILURE_RECOVERY.retriesDisabled;
    return { kind, text: formatRunFailurePresentationText(presentation), presentation };
  }
  const facts = params.facts;
  const code = facts.code;
  const text =
    kind === "rate_limit" && !attempts?.length && facts.requestFailureText
      ? facts.requestFailureText
      : kind === "billing"
        ? renderBillingReplyCopy({
            attempts,
            provider: facts.provider,
            model: facts.model,
            authMode: facts.authMode,
            rawError: failoverError?.rawError ?? params.message,
          })
        : kind === "overloaded"
          ? (code !== AUTH_PROFILE_COOLDOWN_ERROR_CODE && renderFailoverCodeUserCopy(code)) ||
            facts.requestFailureText ||
            renderRateLimitOrOverloadedCopy({ reason: kind, raw: params.message })
          : renderRateLimitReplyCopy({
              message: params.message,
              reason: facts.reason,
              attempts,
              provider: facts.provider,
              code: facts.code,
              rateLimitRetriesExhausted: facts.rateLimitRetriesExhausted,
              cooldownExpiry: failoverError?.soonestCooldownExpiry,
              rateLimitResetAt: facts.rateLimitResetAt,
              model: facts.model,
              locale: params.config?.ui?.prefs?.locale,
              timeZone: params.config?.agents?.defaults?.userTimezone,
              sanitizeText: (rawText) => sanitizeUserFacingText(rawText, { errorContext: true }),
            });
  const accountLimit =
    kind === "rate_limit" &&
    isPeriodicUsageLimitErrorMessage(failoverError?.rawError ?? params.message);
  const longOverload =
    kind === "overloaded" && hasLongProviderRateLimitWait(facts.rateLimitResetAt);
  const presentation = projectSessionRunFailurePresentation({
    observation: {
      provider: facts.provider,
      model: facts.model,
      failoverReason: kind,
      rateLimitResetAt: facts.rateLimitResetAt,
    },
  });
  return {
    kind,
    text,
    presentation: presentation && {
      ...presentation,
      ...((kind === "billing" || accountLimit || longOverload) && {
        requiresUserAction: true as const,
      }),
      ...((accountLimit || longOverload) && {
        description: "Choose another model to continue before this limit resets.",
        recoveries: ["choose_model"] as const,
      }),
    },
  };
}

function collapseRepeatedFailureDetail(message: string): string {
  const parts = message
    .split(/\s+\|\s+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length >= 2 && parts.every((part) => part === parts[0])) {
    return expectDefined(parts[0], "parts entry at 0");
  }
  return message.trim();
}

const EXTERNAL_RUN_FAILURE_DETAIL_MAX_CHARS = 900;
const PREFLIGHT_COMPACTION_FAILURE_PREFIX = "Preflight compaction required but failed:";

type ExternalRunFailureReply = Pick<ReplyPayload, "text" | "presentation"> & {
  text: string;
  isGenericRunnerFailure: boolean;
  summaryAsTitle?: boolean;
  failurePresentation?: RunFailurePresentation;
};

type ExternalRunFailureInput = string | { message: string; error?: unknown };

function declaredUserActionReply(text: string, summaryAsTitle = false): ExternalRunFailureReply {
  return {
    text,
    isGenericRunnerFailure: false,
    summaryAsTitle,
    failurePresentation: {
      title: summaryAsTitle ? text : RUN_FAILURE_FALLBACK_SUMMARY,
      ...(!summaryAsTitle && { description: text }),
      requiresUserAction: true,
    },
  };
}

export function isVerboseFailureDetailEnabled(level: VerboseLevel | undefined): boolean {
  return level === "on" || level === "full";
}

export function buildPreflightCompactionFailureText(
  message: string,
  options?: { includeDetails?: boolean },
): string | null {
  const normalizedMessage = collapseRepeatedFailureDetail(message);
  if (!normalizedMessage.startsWith(PREFLIGHT_COMPACTION_FAILURE_PREFIX)) {
    return null;
  }
  const reason = renderUserFacingText(
    normalizedMessage.slice(PREFLIGHT_COMPACTION_FAILURE_PREFIX.length),
    { errorContext: true },
  )
    .trim()
    .replace(/\s+/gu, " ");
  const classification = classifyCompactionReason(reason);
  if (classification === "unshrinkable_request") {
    return `⚠️ ${reason}`;
  }
  const isTimeout = classification === "timeout";
  const reasonSuffix = options?.includeDetails && reason && !isTimeout ? ` Reason: ${reason}.` : "";
  const summary = isTimeout
    ? "⚠️ This conversation is too long, and shortening it took too long."
    : "⚠️ This conversation is too long, and OpenClaw couldn't shorten it.";
  return `${summary}${reasonSuffix} Try again, use /compact, or use /new to start a fresh session.`;
}

export function buildAuthProfileFailoverFailureText(error: unknown): string | null {
  if (!isFailoverError(error) || !error.provider || !error.authProfileFailure) {
    return null;
  }
  return renderAuthProfileFailoverCopy({
    reason: error.reason,
    provider: error.provider,
    allInCooldown: error.authProfileFailure.allInCooldown,
    recoveryHint: "Open Models in the OpenClaw app to sign in again or choose another login.",
  });
}

function formatVerboseExternalRunFailureText(message: string): string {
  const sanitized = message
    .trim()
    .replace(/^⚠️\s*/u, "")
    .replace(/\s+/gu, " ");
  const detail =
    sanitized.length > EXTERNAL_RUN_FAILURE_DETAIL_MAX_CHARS
      ? `${truncateUtf16Safe(sanitized, EXTERNAL_RUN_FAILURE_DETAIL_MAX_CHARS - 1).trimEnd()}…`
      : sanitized || undefined;
  const summary =
    "⚠️ OpenClaw couldn’t finish this reply. Check the conversation before trying again.";
  return detail ? `${summary}\n\nError details: ${detail}` : summary;
}

export function buildExternalRunFailureReply(
  input: ExternalRunFailureInput,
  options?: {
    includeAuthProfileId?: boolean;
    includeDetails?: boolean;
    replayPrevented?: boolean;
    failoverFacts?: ReplyFailoverFacts;
    failureSummary?: ReturnType<typeof resolveReplyFailureSummary>;
    shouldSurfaceToControlUi?: boolean;
  },
): ExternalRunFailureReply {
  const message = typeof input === "string" ? input : input.message;
  const error = typeof input === "string" ? undefined : input.error;
  const normalizedMessage = collapseRepeatedFailureDetail(message);
  for (const candidate of collectErrorGraphCandidates(error, readErrorCauses)) {
    const failurePresentation =
      candidate instanceof CliCredentialRemovedError
        ? MANUAL_RUN_FAILURE_RECOVERY.accountRemoved
        : candidate instanceof AgentHarnessToolPolicyError
          ? MANUAL_RUN_FAILURE_RECOVERY.toolPolicy
          : isAgentHarnessPreflightError(candidate) ||
              candidate instanceof SkillResourceDeliveryLimitError ||
              candidate instanceof OperatorRefusalError
            ? candidate.failurePresentation
            : undefined;
    const presentation = readRunFailurePresentation(failurePresentation);
    if (presentation) {
      const { title, description, details, ...actions } = presentation;
      const publicTitle = renderUserFacingText(title, { errorContext: true }).trim();
      const publicDescription =
        description && renderUserFacingText(description, { errorContext: true }).trim();
      const publicDetails = details && renderUserFacingText(details, { errorContext: true }).trim();
      const heading = publicTitle || publicDescription;
      if (heading) {
        const publicPresentation = {
          ...actions,
          title: heading,
          ...(publicTitle && publicDescription ? { description: publicDescription } : {}),
          ...(publicDetails ? { details: publicDetails } : {}),
        };
        return {
          text: formatRunFailurePresentationText(publicPresentation),
          failurePresentation: publicPresentation,
          summaryAsTitle: true,
          isGenericRunnerFailure: false,
        };
      }
    }
    const userMessage = renderAgentHarnessPreflightUserMessage(candidate);
    if (userMessage?.trim() && isAgentHarnessPreflightError(candidate)) {
      return declaredUserActionReply(userMessage, candidate.summaryAsTitle === true);
    }
  }
  const systemRepair = projectSessionRunFailurePresentation({ error });
  if (systemRepair) {
    return {
      text: formatRunFailurePresentationText(systemRepair),
      failurePresentation: systemRepair,
      isGenericRunnerFailure: false,
    };
  }
  const terminalNotice = collectErrorGraphCandidates(error, readErrorCauses).find(
    (candidate) => candidate instanceof AgentRunTerminalNoticeError,
  );
  if (terminalNotice) {
    return { text: terminalNotice.notice, isGenericRunnerFailure: false };
  }
  const providerAuthFailure = readProviderAuthFailure(error);
  if (providerAuthFailure) {
    const recovery = buildProviderLoginRecovery({
      provider: isProviderAuthError(error) ? error.provider : describeFailoverError(error).provider,
      providerAuthFailure,
    });
    const next = recovery
      ? recovery.hint
      : {
          wait: "Please try again in a few minutes.",
          admin: "Ask your administrator to allow this account.",
          other: "Open Models in the OpenClaw app to check the connection.",
        }[
          providerAuthFailure.recovery === "wait" || providerAuthFailure.recovery === "admin"
            ? providerAuthFailure.recovery
            : "other"
        ];
    return {
      text: `⚠️ ${providerAuthFailure.message} ${next}`,
      ...(recovery
        ? {
            presentation: recovery.presentation,
            failurePresentation: { title: recovery.hint, recoveries: ["open_models"] as const },
          }
        : {}),
      isGenericRunnerFailure: false,
    };
  }
  const buildUnclassifiedReply = (): ExternalRunFailureReply => {
    const sanitizedMessage = sanitizeUserFacingText(normalizedMessage, { errorContext: true });
    return {
      text: options?.shouldSurfaceToControlUi
        ? renderControlUiAgentFailureCopy()
        : options?.includeDetails
          ? formatVerboseExternalRunFailureText(sanitizedMessage)
          : GENERIC_EXTERNAL_RUN_FAILURE_TEXT,
      isGenericRunnerFailure: true,
    };
  };
  const approvalMessage = resolveExecutionApprovalFailureMessage(normalizedMessage);
  if (approvalMessage) {
    return { text: `⚠️ ${approvalMessage}`, isGenericRunnerFailure: false };
  }
  if (isAgentHarnessPreflightError(error)) {
    return buildUnclassifiedReply();
  }
  const localFailure = findLocalWorkerTaskFailure(error);
  if (localFailure) {
    return {
      text:
        localFailure.code === "overloaded"
          ? "OpenClaw's local workers are at capacity. Check the conversation for completed work before trying again."
          : localFailure instanceof ContextPreparationTimeoutError
            ? localFailure.message
            : "A local worker task timed out. Please try again.",
      isGenericRunnerFailure: false,
    };
  }
  const sandboxMountTimeoutCopy = renderSandboxMountTimeoutCopy(normalizedMessage);
  if (sandboxMountTimeoutCopy) {
    return { text: sandboxMountTimeoutCopy, isGenericRunnerFailure: false };
  }
  const failoverFacts =
    options?.failoverFacts ??
    resolveReplyFailoverFacts(error ?? normalizedMessage, normalizedMessage);
  const failureSummary =
    options?.failureSummary ??
    resolveReplyFailureSummary({
      error,
      message,
      facts: failoverFacts,
      attempts: readFallbackAttempts(error),
    });
  const declaredMessage = readErrorUserMessage(error);
  if (declaredMessage && failureSummary?.kind !== "billing") {
    const text = renderUserFacingText(declaredMessage, { errorContext: true });
    if (text.trim()) {
      return declaredUserActionReply(text);
    }
  }
  const failoverCodeCopy =
    failureSummary?.kind !== "billing" && failoverFacts.rateLimitResetAt === undefined
      ? renderFailoverCodeUserCopy(failoverFacts.code, failoverFacts.reason)
      : undefined;
  if (failoverCodeCopy) {
    return { text: failoverCodeCopy, isGenericRunnerFailure: false };
  }
  const runtimeCoordinationFailure =
    failoverFacts.code && isNonProviderRuntimeCoordinationError(error)
      ? renderRuntimeCoordinationFailureCopy(failoverFacts.code)
      : undefined;
  if (runtimeCoordinationFailure) {
    return { text: runtimeCoordinationFailure, isGenericRunnerFailure: false };
  }
  const oauthRefreshFailure =
    classifyOAuthRefreshFailureError(error) ?? classifyOAuthRefreshFailure(normalizedMessage);
  const providerLoginRecovery = buildProviderLoginRecovery({
    provider: oauthRefreshFailure
      ? (oauthRefreshFailure.provider ?? undefined)
      : failoverFacts.provider,
    oauthReason: oauthRefreshFailure?.reason,
    failoverReason: failoverFacts.reason,
    authMode: failoverFacts.authMode,
  });
  if (oauthRefreshFailure) {
    if (oauthRefreshFailure.reason && providerLoginRecovery) {
      return {
        text: `⚠️ ${providerLoginRecovery.hint}`,
        presentation: providerLoginRecovery.presentation,
        failurePresentation: { title: providerLoginRecovery.hint, recoveries: ["open_models"] },
        isGenericRunnerFailure: false,
      };
    }
    const providerText = oauthRefreshFailure.provider ? ` for ${oauthRefreshFailure.provider}` : "";
    const loginCommand = buildOAuthRefreshFailureLoginCommand(oauthRefreshFailure.provider, {
      surface: "chat",
    });
    return {
      text: `⚠️ Model login failed on the gateway${providerText}. Please try again. If this keeps happening, send ${formatInlineCodeSpan(loginCommand)} from a private chat or the OpenClaw app.`,
      isGenericRunnerFailure: false,
    };
  }
  const authProfileFailoverFailure = buildAuthProfileFailoverFailureText(error);
  if (authProfileFailoverFailure) {
    return {
      text: providerLoginRecovery
        ? `${providerLoginRecovery.hint}\n\n${authProfileFailoverFailure}`
        : authProfileFailoverFailure,
      ...(providerLoginRecovery
        ? {
            presentation: providerLoginRecovery.presentation,
            failurePresentation: {
              title: providerLoginRecovery.hint,
              recoveries: ["open_models"] as const,
            },
          }
        : {}),
      isGenericRunnerFailure: false,
    };
  }
  const cliTerminalStopError = findCliTerminalStopError(error);
  if (cliTerminalStopError) {
    const failurePresentation: RunFailurePresentation | undefined =
      cliTerminalStopError.code === "cli_max_turns"
        ? {
            title: "The reply reached its work limit.",
            description: "Narrow the task or increase the turn limit before continuing.",
            requiresUserAction: true,
          }
        : undefined;
    return {
      text: failurePresentation
        ? formatRunFailurePresentationText(failurePresentation)
        : renderUserFacingText(cliTerminalStopError.message, { errorContext: true }),
      failurePresentation,
      isGenericRunnerFailure: false,
    };
  }
  const cliTimeoutError = findCliTimeoutError(error);
  const cliBackendTimeoutFailure = renderCliTimeoutReplyCopy({
    message: normalizedMessage,
    cliTimeout: cliTimeoutError?.cliTimeout,
    provider: cliTimeoutError?.provider,
    replayPrevented: options?.replayPrevented,
  });
  if (cliBackendTimeoutFailure) {
    return { text: cliBackendTimeoutFailure, isGenericRunnerFailure: false };
  }
  if (
    error instanceof FailoverError &&
    error.userMessage &&
    (failureSummary?.kind !== "billing" || readFallbackAttempts(error).length < 2)
  ) {
    return { text: error.userMessage, isGenericRunnerFailure: false, summaryAsTitle: true };
  }
  if (
    failoverFacts.rateLimitRetriesExhausted !== undefined ||
    failoverFacts.rateLimitResetAt !== undefined
  ) {
    if (failureSummary) {
      return {
        text: failureSummary.text,
        failurePresentation: failureSummary.presentation,
        isGenericRunnerFailure: false,
      };
    }
  }
  const providerRequestError = failoverFacts.providerRequestError;
  if (
    failureSummary &&
    (options?.shouldSurfaceToControlUi ||
      failureSummary.kind === "billing" ||
      !providerRequestError)
  ) {
    return {
      text: failureSummary.text,
      failurePresentation: failureSummary.presentation,
      isGenericRunnerFailure: false,
    };
  }
  if (providerRequestError) {
    return { text: providerRequestError.userMessage, isGenericRunnerFailure: false };
  }
  const authError = isProviderAuthError(error) ? error : undefined;
  const missingApiKeyFailure = renderMissingApiKeyReplyCopy(
    authError
      ? { provider: authError.provider, providerGuidance: authError.providerGuidance }
      : undefined,
  );
  if (missingApiKeyFailure) {
    return {
      text: missingApiKeyFailure,
      failurePresentation: { title: missingApiKeyFailure, recoveries: ["open_models"] },
      isGenericRunnerFailure: false,
    };
  }
  const codexAppServerFailure = renderCodexAppServerFailureCopy(normalizedMessage);
  if (codexAppServerFailure) {
    return { text: codexAppServerFailure, isGenericRunnerFailure: false };
  }
  const classifiedFailure =
    failoverFacts.requestFailureText ?? renderAssistantRequestFailureCopy(failoverFacts);
  if (classifiedFailure) {
    return { text: classifiedFailure, isGenericRunnerFailure: false };
  }
  return {
    text: options?.shouldSurfaceToControlUi
      ? renderControlUiAgentFailureCopy()
      : options?.includeDetails
        ? formatVerboseExternalRunFailureText(
            renderUserFacingText(normalizedMessage, { errorContext: true }),
          )
        : GENERIC_EXTERNAL_RUN_FAILURE_TEXT,
    isGenericRunnerFailure: true,
  };
}

export function markAgentRunFailureReplyPayload<T extends ReplyPayload>(payload: T): T {
  payload.isError = true;
  return setReplyPayloadMetadata(payload, {
    deliverDespiteSourceReplySuppression: true,
    runFailureReply: true,
  });
}

export function markPostCompactionModelFailurePayload(
  postCompactionModelFailure: true | undefined,
  payload: ReplyPayload,
): ReplyPayload {
  return postCompactionModelFailure === true &&
    payload.isError === true &&
    isReplyPayloadTerminalContent(payload) &&
    payload.text !== undefined
    ? setReplyPayloadMetadata(payload, { postCompactionModelFailure: true })
    : payload;
}

export function renderPostCompactionModelFailurePayload(payload: ReplyPayload): ReplyPayload {
  return getReplyPayloadMetadata(payload)?.postCompactionModelFailure === true &&
    payload.text !== undefined
    ? copyReplyPayloadMetadata(payload, {
        ...payload,
        text: `⚠️ Context compaction succeeded, but the later model request still failed. ${payload.text.replace(/^⚠️\s*/u, "")}`,
      })
    : payload;
}

export function resolveAgentRunFailureText(params: {
  text: string;
  replyExpectation: ReplyExpectation;
  isGenericRunnerFailure: boolean;
  visibleReplyDelivered: boolean;
}): string {
  return params.replyExpectation === "optional" &&
    params.isGenericRunnerFailure &&
    !params.visibleReplyDelivered
    ? ""
    : params.text;
}

export function buildTerminalAgentRunFailureReplyPayload(params: {
  replyExpectation: ReplyExpectation;
  visibleReplyDelivered: boolean;
}): ReplyPayload {
  return markAgentRunFailureReplyPayload({
    text: resolveAgentRunFailureText({
      ...params,
      text: GENERIC_EXTERNAL_RUN_FAILURE_TEXT,
      isGenericRunnerFailure: true,
    }),
  });
}

export function shouldAppendRefusalToMediaOnlyReply(
  failure: ReplyPayload | undefined,
  payloads: readonly ReplyPayload[],
): boolean {
  if (!failure || !isProviderRefusalNoticeText(failure.text ?? "")) {
    return false;
  }
  const terminalPayloads = payloads.filter(isReplyPayloadTerminalContent);
  return (
    terminalPayloads.length > 0 &&
    terminalPayloads.every(
      (payload) =>
        resolveSendableOutboundReplyParts(payload).hasMedia &&
        !hasReplyPayloadContent({ ...payload, mediaUrl: undefined, mediaUrls: undefined }) &&
        !hasReplyPayloadSpeechContent(payload),
    )
  );
}

export async function resolveTerminalAgentRunFailurePayload(params: {
  result: EmbeddedAgentRunResult;
  run: Parameters<typeof shouldDeliverMissingReplyNotice>[0];
  visibleReplyDelivered: () => Promise<boolean>;
}): Promise<ReplyPayload | undefined> {
  const terminalError = params.result.meta?.error;
  if (params.result.meta?.suppressErrorNotice) {
    params.result.payloads = params.result.payloads?.filter((payload) => {
      const metadata = getReplyPayloadMetadata(payload);
      return (
        !payload.isError ||
        (!isReplyPayloadTerminalContent(payload) && !metadata?.runFailureReply) ||
        metadata?.precedingInputAnswer ||
        metadata?.toolErrorWarning
      );
    });
    return markAgentRunFailureReplyPayload({ text: "" });
  }
  const missingReplyNotice =
    terminalError?.kind === "incomplete_turn" &&
    terminalError.message.startsWith(MISSING_REPLY_NOTICE_TEXT);
  const suppressMissingReplyNotice =
    missingReplyNotice && !shouldDeliverMissingReplyNotice(params.run);
  const ownedFailureNotice = params.result.payloads?.find(
    (payload) =>
      payload.isError === true &&
      ((payload.isStatusNotice === true &&
        getReplyPayloadMetadata(payload)?.assistantTranscriptOwned === true) ||
        isProviderRefusalNoticeText(payload.text ?? "")),
  );
  if (ownedFailureNotice) {
    params.result.payloads = params.result.payloads?.filter(
      (payload) => payload !== ownedFailureNotice,
    );
    if (ownedFailureNotice.text) {
      ownedFailureNotice.text =
        resolveSettledProviderRefusalNotice(terminalError?.message, ownedFailureNotice.text) ??
        ownedFailureNotice.text;
    }
    return suppressMissingReplyNotice
      ? undefined
      : markAgentRunFailureReplyPayload(ownedFailureNotice);
  }
  if (suppressMissingReplyNotice) {
    return undefined;
  }
  if (missingReplyNotice) {
    return markAgentRunFailureReplyPayload(createMissingReplyNotice(terminalError.message));
  }
  const replyExpectation = resolveReplyExpectation(params.run);
  if (
    terminalError?.kind === "incomplete_turn" &&
    isProviderRefusalNoticeText(terminalError.message) &&
    (isRequiredReplyExpectation(replyExpectation) || !isSyntheticSourceReplyTurn(params.run))
  ) {
    return markAgentRunFailureReplyPayload({ text: terminalError.message });
  }
  if (terminalError) {
    const reply = buildExternalRunFailureReply({
      message: terminalError.message,
      error: terminalError,
    });
    if (!reply.isGenericRunnerFailure) {
      return markAgentRunFailureReplyPayload({
        text: reply.text,
        presentation: reply.presentation,
      });
    }
  }
  return buildTerminalAgentRunFailureReplyPayload({
    replyExpectation,
    visibleReplyDelivered:
      replyExpectation === "optional" ? await params.visibleReplyDelivered() : false,
  });
}

export function buildKnownAgentRunFailureReplyPayload(params: {
  err: unknown;
  sessionCtx: TemplateContext;
  resolvedVerboseLevel: VerboseLevel | undefined;
  config?: OpenClawConfig;
  audience?: ReplyFailureAudience;
}): ReplyPayload | undefined {
  const message = formatErrorMessage(params.err);
  if (isAgentHarnessPreflightError(params.err) || findLocalWorkerTaskFailure(params.err)) {
    const reply = buildExternalRunFailureReply({
      message,
      error: params.err,
    });
    return reply.isGenericRunnerFailure
      ? undefined
      : markAgentRunFailureReplyPayload({ text: reply.text });
  }
  const failoverFacts = resolveReplyFailoverFacts(params.err, message, params.config);
  const attempts = readFallbackAttempts(params.err);
  const withDetail = (text: string) =>
    appendAudienceFailureDetail(text, params.err, params.sessionCtx, params.config);
  const sharedText = resolveSharedProviderFailureText({
    ...params,
    attempts,
    error: params.err,
    facts: failoverFacts,
  });
  if (sharedText) {
    return markAgentRunFailureReplyPayload({
      text: withDetail(sharedText),
    });
  }
  const failureSummary = resolveReplyFailureSummary({
    error: params.err,
    message,
    facts: failoverFacts,
    attempts,
    config: params.config,
  });
  const knownFailureText =
    failureSummary?.kind === "billing"
      ? failureSummary.text
      : (buildPreflightCompactionFailureText(message, {
          includeDetails: isVerboseFailureDetailEnabled(params.resolvedVerboseLevel),
        }) ?? failureSummary?.text);
  const externalRunFailureReply: ExternalRunFailureReply = knownFailureText
    ? { text: knownFailureText, isGenericRunnerFailure: false }
    : buildExternalRunFailureReply(
        { message, error: params.err },
        {
          includeAuthProfileId: !isNonDirectConversationContext(params.sessionCtx),
          includeDetails: isVerboseFailureDetailEnabled(params.resolvedVerboseLevel),
          failoverFacts,
        },
      );
  if (externalRunFailureReply.isGenericRunnerFailure) {
    return undefined;
  }
  return markAgentRunFailureReplyPayload({
    text:
      externalRunFailureReply.summaryAsTitle ||
      externalRunFailureReply.failurePresentation?.requiresUserAction === true
        ? externalRunFailureReply.text
        : withDetail(externalRunFailureReply.text),
    ...(externalRunFailureReply.presentation
      ? { presentation: externalRunFailureReply.presentation }
      : {}),
  });
}
