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
  renderControlUiAgentFailureCopy,
  renderRuntimeCoordinationFailureCopy,
  renderSandboxMountTimeoutCopy,
  renderSharedProviderFailureCopy,
} from "../../agents/failover/assistant-request-failure-copy.js";
import { renderAuthProfileFailoverCopy } from "../../agents/failover/auth-user-copy.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../../agents/failover/error.js";
import {
  ContextPreparationTimeoutError,
  findLocalWorkerTaskFailure,
} from "../../agents/failover/local-preparation-error.js";
import { resolveExecutionApprovalFailureMessage } from "../../agents/failover/message-patterns.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import {
  renderBillingReplyCopy,
  renderCliTimeoutReplyCopy,
  renderCodexAppServerFailureCopy,
  renderFailoverCodeUserCopy,
  renderMissingApiKeyReplyCopy,
  renderRateLimitOrOverloadedCopy,
  renderRateLimitReplyCopy,
  type ReplyFallbackAttempt,
} from "../../agents/failover/user-copy.js";
import { messageCopy } from "../../agents/failover/user-message-catalog.js";
import { isAgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { isProviderAuthError } from "../../agents/model-auth-runtime-shared.js";
import { TranscriptContinuationUnsupportedError } from "../../agents/model-fallback-transcript-continuation.js";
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
import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  readErrorCauses,
} from "../../infra/errors.js";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { readProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  isProviderRefusalNoticeText,
  resolveSettledProviderRefusalNotice,
} from "../../shared/assistant-error-format.js";
import { formatInlineCodeSpan } from "../../shared/markdown-code.js";
import { resolveMessageLocale } from "../../shared/message-locale.js";
import { HISTORY_SUMMARY_FAILED_MESSAGE } from "../../shared/run-failure-notice.js";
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
  locale?: string;
}): { kind: "billing" | "rate_limit" | "overloaded"; text: string } | undefined {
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
  const facts = params.facts;
  const code = facts.code;
  const text =
    kind === "rate_limit" && !attempts?.length && facts.requestFailureText
      ? facts.requestFailureText
      : kind === "billing"
        ? renderBillingReplyCopy({
            locale: params.locale,
            attempts,
            provider: facts.provider,
            model: facts.model,
            authMode: facts.authMode,
            rawError: failoverError?.rawError ?? params.message,
          })
        : kind === "overloaded"
          ? (code !== AUTH_PROFILE_COOLDOWN_ERROR_CODE &&
              renderFailoverCodeUserCopy(code, facts.reason, params.locale)) ||
            facts.requestFailureText ||
            renderRateLimitOrOverloadedCopy({
              reason: kind,
              raw: params.message,
              locale: params.locale,
            })
          : renderRateLimitReplyCopy({
              message: params.message,
              reason: facts.reason,
              attempts,
              requestedAttempt: facts.requestedAttempt,
              provider: facts.provider,
              code: facts.code,
              rateLimitRetriesExhausted: facts.rateLimitRetriesExhausted,
              cooldownExpiry: failoverError?.soonestCooldownExpiry,
              rateLimitResetAt: facts.rateLimitResetAt,
              model: facts.model,
              locale: params.locale ?? params.config?.messages?.locale,
              formatLocale: params.config?.ui?.prefs?.locale,
              timeZone: params.config?.agents?.defaults?.userTimezone,
              sanitizeText: (rawText) => sanitizeUserFacingText(rawText, { errorContext: true }),
            });
  return { kind, text };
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
  summaryAsTitle?: true;
};

type ExternalRunFailureInput = string | { message: string; error?: unknown };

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

export function buildAuthProfileFailoverFailureText(
  error: unknown,
  locale?: string,
): string | null {
  if (!isFailoverError(error) || !error.provider || !error.authProfileFailure) {
    return null;
  }
  return renderAuthProfileFailoverCopy({
    locale,
    reason: error.reason,
    provider: error.provider,
    allInCooldown: error.authProfileFailure.allInCooldown,
    recoveryHint:
      resolveMessageLocale(locale) === "de"
        ? "Öffne in der OpenClaw-App „Modelle“, um dich erneut anzumelden oder eine andere Anmeldung auszuwählen."
        : "Open Models in the OpenClaw app to sign in again or choose another login.",
  });
}

function formatVerboseExternalRunFailureText(message: string, locale?: string): string {
  const sanitized = message
    .trim()
    .replace(/^⚠️\s*/u, "")
    .replace(/\s+/gu, " ");
  const detail =
    sanitized.length > EXTERNAL_RUN_FAILURE_DETAIL_MAX_CHARS
      ? `${truncateUtf16Safe(sanitized, EXTERNAL_RUN_FAILURE_DETAIL_MAX_CHARS - 1).trimEnd()}…`
      : sanitized || undefined;
  if (resolveMessageLocale(locale) === "de") {
    const summary =
      "⚠️ OpenClaw konnte diese Antwort nicht abschließen. Prüfe den Gesprächsverlauf, bevor du es erneut versuchst.";
    return detail ? `${summary}\n\nFehlerdetails: ${detail}` : summary;
  }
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
    locale?: string;
  },
): ExternalRunFailureReply {
  const message = typeof input === "string" ? input : input.message;
  const error = typeof input === "string" ? undefined : input.error;
  if (error instanceof TranscriptContinuationUnsupportedError) {
    const cause = renderSharedProviderFailureCopy({
      reason: describeFailoverError(error.cause).reason,
      owner: false,
      checkWork: true,
      locale: options?.locale,
    });
    const explanation =
      resolveMessageLocale(options?.locale) === "de"
        ? "Das Ersatzmodell konnte das gespeicherte Gespräch nicht fortsetzen. Beim Neustart könnten bereits erledigte Aktionen erneut ausgeführt werden."
        : "The backup couldn't continue from the saved conversation. Restarting could repeat completed actions.";
    return { text: cause ? `${cause} ${explanation}` : explanation, isGenericRunnerFailure: false };
  }
  const normalizedMessage = collapseRepeatedFailureDetail(message);
  const removedCredential = collectErrorGraphCandidates(error, readErrorCauses).find(
    (candidate) => candidate instanceof CliCredentialRemovedError,
  );
  if (removedCredential) {
    return {
      text: `⚠️ ${removedCredential.userMessage(options?.includeAuthProfileId)}`,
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
      locale: options?.locale,
    });
    const next =
      recovery?.hint ??
      messageCopy(
        options?.locale,
        providerAuthFailure.recovery === "wait"
          ? "SIGN_IN_TRY_AGAIN"
          : providerAuthFailure.recovery === "admin"
            ? "SIGN_IN_ASK_ADMIN"
            : "SIGN_IN_CHECK_CONNECTION",
      );
    return {
      text: `⚠️ ${providerAuthFailure.message} ${next}`,
      ...(recovery ? { presentation: recovery.presentation } : {}),
      isGenericRunnerFailure: false,
    };
  }
  const buildUnclassifiedReply = (): ExternalRunFailureReply => {
    const sanitizedMessage = sanitizeUserFacingText(normalizedMessage, { errorContext: true });
    return {
      text: options?.shouldSurfaceToControlUi
        ? renderControlUiAgentFailureCopy(options?.locale)
        : options?.includeDetails
          ? formatVerboseExternalRunFailureText(sanitizedMessage, options?.locale)
          : messageCopy(options?.locale, "GENERIC_EXTERNAL_RUN_FAILURE_TEXT"),
      isGenericRunnerFailure: true,
    };
  };
  const approvalMessage = resolveExecutionApprovalFailureMessage(normalizedMessage);
  if (approvalMessage) {
    return { text: `⚠️ ${approvalMessage}`, isGenericRunnerFailure: false };
  }
  if (
    collectErrorGraphCandidates(error, readErrorCauses).some(
      (candidate) => candidate instanceof SkillResourceDeliveryLimitError,
    )
  ) {
    return {
      text: "⚠️ Selected skill resources exceed the 8 MiB delivery limit. Select fewer skills, then try again.",
      isGenericRunnerFailure: false,
    };
  }
  if (isAgentHarnessPreflightError(error)) {
    const userMessage = renderAgentHarnessPreflightUserMessage(error);
    if (userMessage !== undefined) {
      return {
        text: userMessage,
        isGenericRunnerFailure: false,
        ...(error.summaryAsTitle ? { summaryAsTitle: true } : {}),
      };
    }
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
    resolveReplyFailoverFacts(
      error ?? normalizedMessage,
      normalizedMessage,
      undefined,
      options?.locale,
    );
  const failoverCodeCopy =
    options?.failureSummary?.kind !== "billing" && failoverFacts.rateLimitResetAt === undefined
      ? renderFailoverCodeUserCopy(failoverFacts.code, failoverFacts.reason, options?.locale)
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
    locale: options?.locale,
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
        isGenericRunnerFailure: false,
      };
    }
    const german = resolveMessageLocale(options?.locale) === "de";
    const providerText = oauthRefreshFailure.provider
      ? `${german ? " bei " : " for "}${oauthRefreshFailure.provider}`
      : "";
    const loginCommand = buildOAuthRefreshFailureLoginCommand(oauthRefreshFailure.provider, {
      surface: "chat",
    });
    return {
      text: german
        ? `⚠️ Die Modellanmeldung${providerText} ist auf dem Gateway fehlgeschlagen. Versuche es erneut. Wenn das Problem weiterhin besteht, sende ${formatInlineCodeSpan(loginCommand)} in einem privaten Chat oder in der OpenClaw-App.`
        : `⚠️ Model login failed on the gateway${providerText}. Please try again. If this keeps happening, send ${formatInlineCodeSpan(loginCommand)} from a private chat or the OpenClaw app.`,
      isGenericRunnerFailure: false,
    };
  }
  const authProfileFailoverFailure = buildAuthProfileFailoverFailureText(error, options?.locale);
  if (authProfileFailoverFailure) {
    return {
      text: providerLoginRecovery
        ? `${providerLoginRecovery.hint}\n\n${authProfileFailoverFailure}`
        : authProfileFailoverFailure,
      ...(providerLoginRecovery ? { presentation: providerLoginRecovery.presentation } : {}),
      isGenericRunnerFailure: false,
    };
  }
  const cliTerminalStopError = findCliTerminalStopError(error);
  if (cliTerminalStopError) {
    return {
      text: renderUserFacingText(cliTerminalStopError.message, {
        errorContext: true,
        locale: options?.locale,
      }),
      isGenericRunnerFailure: false,
    };
  }
  const cliTimeoutError = findCliTimeoutError(error);
  const cliBackendTimeoutFailure = renderCliTimeoutReplyCopy({
    locale: options?.locale,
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
    (options?.failureSummary?.kind !== "billing" || readFallbackAttempts(error).length < 2)
  ) {
    return { text: error.userMessage, isGenericRunnerFailure: false, summaryAsTitle: true };
  }
  if (
    failoverFacts.rateLimitRetriesExhausted !== undefined ||
    failoverFacts.rateLimitResetAt !== undefined
  ) {
    const summary =
      options?.failureSummary ??
      resolveReplyFailureSummary({
        error,
        message,
        facts: failoverFacts,
        attempts: readFallbackAttempts(error),
        locale: options?.locale,
      });
    if (summary) {
      return { text: summary.text, isGenericRunnerFailure: false };
    }
  }
  const providerRequestError = failoverFacts.providerRequestError;
  if (
    options?.failureSummary &&
    (options.shouldSurfaceToControlUi ||
      options.failureSummary.kind === "billing" ||
      !providerRequestError)
  ) {
    return { text: options.failureSummary.text, isGenericRunnerFailure: false };
  }
  if (providerRequestError) {
    return { text: providerRequestError.userMessage, isGenericRunnerFailure: false };
  }
  const authError = isProviderAuthError(error) ? error : undefined;
  const missingApiKeyFailure = renderMissingApiKeyReplyCopy(
    authError
      ? {
          provider: authError.provider,
          providerGuidance: authError.providerGuidance,
          locale: options?.locale,
        }
      : undefined,
  );
  if (missingApiKeyFailure) {
    return { text: missingApiKeyFailure, isGenericRunnerFailure: false };
  }
  const codexAppServerFailure = renderCodexAppServerFailureCopy(normalizedMessage, options?.locale);
  if (codexAppServerFailure) {
    return { text: codexAppServerFailure, isGenericRunnerFailure: false };
  }
  const ownError = failoverFacts.requestedAttempt?.error ?? normalizedMessage;
  if (ownError.includes(HISTORY_SUMMARY_FAILED_MESSAGE)) {
    return {
      text: `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}`,
      isGenericRunnerFailure: false,
      summaryAsTitle: true,
    };
  }
  const classifiedFailure =
    failoverFacts.requestFailureText ??
    renderAssistantRequestFailureCopy(failoverFacts, options?.locale);
  if (classifiedFailure) {
    return { text: classifiedFailure, isGenericRunnerFailure: false };
  }
  return {
    text: options?.shouldSurfaceToControlUi
      ? renderControlUiAgentFailureCopy(options?.locale)
      : options?.includeDetails
        ? formatVerboseExternalRunFailureText(
            renderUserFacingText(normalizedMessage, {
              errorContext: true,
              locale: options?.locale,
            }),
            options?.locale,
          )
        : messageCopy(options?.locale, "GENERIC_EXTERNAL_RUN_FAILURE_TEXT"),
    isGenericRunnerFailure: true,
  };
}

export function markAgentRunFailureReplyPayload<T extends ReplyPayload>(
  payload: T,
  generic = false,
): T {
  payload.isError = true;
  return setReplyPayloadMetadata(payload, {
    deliverDespiteSourceReplySuppression: true,
    runFailureReply: true,
    ...(generic && payload.text ? { genericRunFailure: true as const } : {}),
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

export function renderPostCompactionModelFailurePayload(
  payload: ReplyPayload,
  locale?: string,
): ReplyPayload {
  return getReplyPayloadMetadata(payload)?.postCompactionModelFailure === true &&
    payload.text !== undefined
    ? copyReplyPayloadMetadata(payload, {
        ...payload,
        text: `⚠️ ${resolveMessageLocale(locale) === "de" ? "Die Kontextkomprimierung war erfolgreich, aber die anschließende Modellanfrage ist fehlgeschlagen." : "Context compaction succeeded, but the later model request still failed."} ${payload.text.replace(/^⚠️\s*/u, "")}`,
      })
    : payload;
}

export function resolveAgentRunFailure(params: {
  text?: string;
  inputProvenance?: InputProvenance;
  replyExpectation: ReplyExpectation;
  isGenericRunnerFailure: boolean;
  visibleReplyDelivered: boolean;
}): { text: string; suppressErrorNotice?: true } {
  if (
    !params.isGenericRunnerFailure ||
    params.replyExpectation !== "optional" ||
    params.visibleReplyDelivered
  ) {
    return { text: params.text ?? messageCopy(undefined, "GENERIC_EXTERNAL_RUN_FAILURE_TEXT") };
  }
  const source = params.inputProvenance;
  return source?.kind === "internal_system" && source.sourceTool === "session_state"
    ? { text: "", suppressErrorNotice: true }
    : { text: "" };
}

export function buildTerminalAgentRunFailureReplyPayload(params: {
  locale?: string;
  replyExpectation: ReplyExpectation;
  visibleReplyDelivered: boolean;
}): ReplyPayload {
  const { text } = resolveAgentRunFailure({
    ...params,
    text: messageCopy(params.locale, "GENERIC_EXTERNAL_RUN_FAILURE_TEXT"),
    isGenericRunnerFailure: true,
  });
  return markAgentRunFailureReplyPayload({ text }, true);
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
  run: Parameters<typeof shouldDeliverMissingReplyNotice>[0] & { messageLocale?: string };
  visibleReplyDelivered: () => Promise<boolean>;
}): Promise<ReplyPayload | undefined> {
  if (params.result.meta?.suppressErrorNotice === true) {
    return undefined;
  }
  const terminalError = params.result.meta?.error;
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
  return buildTerminalAgentRunFailureReplyPayload({
    locale: params.run.messageLocale,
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
  if (
    params.err instanceof TranscriptContinuationUnsupportedError ||
    isAgentHarnessPreflightError(params.err) ||
    findLocalWorkerTaskFailure(params.err)
  ) {
    const reply = buildExternalRunFailureReply(
      {
        message,
        error: params.err,
      },
      { locale: params.sessionCtx.MessageLocale },
    );
    return reply.isGenericRunnerFailure
      ? undefined
      : markAgentRunFailureReplyPayload({ text: reply.text });
  }
  const failoverFacts = resolveReplyFailoverFacts(
    params.err,
    message,
    params.config,
    params.sessionCtx.MessageLocale,
  );
  const attempts = readFallbackAttempts(params.err);
  const withDetail = (text: string) =>
    appendAudienceFailureDetail(
      text,
      params.err,
      params.sessionCtx,
      params.config,
      params.sessionCtx.MessageLocale,
    );
  const sharedText = resolveSharedProviderFailureText({
    ...params,
    locale: params.sessionCtx.MessageLocale,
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
    locale: params.sessionCtx.MessageLocale,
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
          locale: params.sessionCtx.MessageLocale,
        },
      );
  if (externalRunFailureReply.isGenericRunnerFailure) {
    return undefined;
  }
  return markAgentRunFailureReplyPayload({
    text: externalRunFailureReply.summaryAsTitle
      ? externalRunFailureReply.text
      : withDetail(externalRunFailureReply.text),
    ...(externalRunFailureReply.presentation
      ? { presentation: externalRunFailureReply.presentation }
      : {}),
  });
}
