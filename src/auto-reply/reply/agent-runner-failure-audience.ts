import { parseRetryAfterErrorTiming } from "@openclaw/ai/internal/retry-after";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { classifyOAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { CliCredentialRemovedError } from "../../agents/cli-runner/auth-profile-preparation-error.js";
import {
  findCliTerminalStopError,
  findCliTimeoutError,
  isFailoverError,
} from "../../agents/failover-error.js";
import {
  API_KEY_EXPIRED_ERROR_CODE,
  appendFailoverErrorDetail,
  renderSharedProviderFailureCopy,
} from "../../agents/failover/assistant-request-failure-copy.js";
import { CLI_LIVE_SESSION_REFUSAL_TEXT } from "../../agents/failover/error.js";
import type { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import type { ReplyFallbackAttempt } from "../../agents/failover/user-copy.js";
import { AgentHarnessModelRequestPolicyError } from "../../agents/harness/errors.js";
import { isProviderAuthError } from "../../agents/model-auth-runtime-shared.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { collectErrorGraphCandidates, readErrorCauses } from "../../infra/errors.js";
import { readGatewayCredentialFailure } from "../../shared/assistant-error-format.js";
import { formatInlineCodeSpan } from "../../shared/markdown-code.js";
import { providerNoticeTitle } from "../../shared/provider-failure-notice.js";
import {
  isProviderErrorDetailsEnabled,
  stripProviderErrorDetails,
} from "../../shared/provider-run-failure-presentation.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun } from "./queue/types.js";

export type ReplyFailureAudience = FollowupRun["providerFailureAudience"];

type ExternalFailureConversationContext = Pick<
  TemplateContext,
  "ChatType" | "Provider" | "SessionKey" | "Surface"
>;

export function isNonDirectConversationContext(ctx: ExternalFailureConversationContext): boolean {
  const chatType = normalizeLowercaseStringOrEmpty(ctx.ChatType);
  return chatType === "group" || chatType === "channel";
}

export function isOwnerTurn({ providerFailureAudience, run }: FollowupRun): boolean {
  return (
    providerFailureAudience === "owner" &&
    run.senderIsOwner === true &&
    run.internalEventExecution === undefined
  );
}

export function nameFailedConnection(params: {
  text: string;
  facts: ReturnType<typeof resolveReplyFailoverFacts>;
  ownerTurn?: boolean;
  sessionCtx: ExternalFailureConversationContext;
  config?: OpenClawConfig;
}): string {
  const { text, facts, sessionCtx } = params;
  return params.ownerTurn &&
    facts.connectionFailureModel &&
    !facts.connectionFailureModel.includes("`") &&
    text === facts.requestFailureText &&
    normalizeChatType(sessionCtx.ChatType) === "direct" &&
    isProviderErrorDetailsEnabled(params.config, "direct") &&
    ![sessionCtx.Provider, sessionCtx.Surface].some((channel) => isInternalMessageChannel(channel))
    ? text.replace(
        /^⚠️ /u,
        () => `⚠️ ${formatInlineCodeSpan(facts.connectionFailureModel)} request failed: `,
      )
    : text;
}

export function appendAudienceFailureDetail(
  text: string,
  error: unknown,
  ctx: ExternalFailureConversationContext,
  config?: OpenClawConfig,
): string {
  const shared = isNonDirectConversationContext(ctx);
  if (!isProviderErrorDetailsEnabled(config, shared ? "group" : "direct")) {
    return isFailoverError(error) ? stripProviderErrorDetails(text) : text;
  }
  return appendFailoverErrorDetail(text, error, shared);
}

function formatSharedRetryTime(
  resetAt: number | undefined,
  config?: OpenClawConfig,
): string | undefined {
  if (
    resetAt === undefined ||
    resetAt <= Date.now() ||
    !Number.isFinite(new Date(resetAt).getTime())
  ) {
    return undefined;
  }
  try {
    return new Intl.DateTimeFormat(config?.ui?.prefs?.locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
      timeZone: config?.agents?.defaults?.userTimezone,
    }).format(resetAt);
  } catch {
    return new Date(resetAt).toISOString();
  }
}

export function resolveSharedProviderFailureText(params: {
  error: unknown;
  facts: ReturnType<typeof resolveReplyFailoverFacts>;
  attempts?: readonly ReplyFallbackAttempt[];
  sessionCtx: ExternalFailureConversationContext;
  audience?: ReplyFailureAudience;
  toolExecutionStarted?: boolean;
  config?: OpenClawConfig;
}): string | undefined {
  const { error, facts, attempts, audience } = params;
  const summary = isFailoverError(error) ? error : undefined;
  const allowance =
    summary?.providerAuthoredUserMessage && facts.reason === "rate_limit" && summary.userMessage;
  if (
    (!audience && !allowance) ||
    !isNonDirectConversationContext(params.sessionCtx) ||
    findCliTimeoutError(error) ||
    findCliTerminalStopError(error) ||
    error instanceof AgentHarnessModelRequestPolicyError ||
    (summary?.providerAuthoredUserMessage && !allowance) ||
    facts.providerRequestError?.code === "provider_conversation_state_error" ||
    CLI_LIVE_SESSION_REFUSAL_TEXT.has(facts.code) ||
    facts.code === "incomplete_tool_call"
  ) {
    return undefined;
  }
  const requested = summary?.requested;
  const ownCause =
    !requested || (summary?.provider === facts.provider && summary?.model === facts.model);
  const transient =
    facts.reason === "timeout" ||
    facts.reason === "server_error" ||
    facts.reason === "overloaded" ||
    facts.reason === "rate_limit";
  const blockingAttempt =
    !requested && transient
      ? attempts?.find(
          (a) => a.reason === "billing" || a.reason === "auth" || a.reason === "auth_permanent",
        )
      : undefined;
  const credentialReason =
    ownCause && facts.reason !== "context_overflow" ? resolveCredentialReason(error) : undefined;
  const gateway = blockingAttempt
    ? readGatewayCredentialFailure(
        blockingAttempt.error,
        blockingAttempt.code,
        blockingAttempt.status,
      )
    : facts.specificProviderAccessFailure;
  const reason =
    gateway === "gateway_credential_missing" || gateway === "gateway_provider_not_in_session"
      ? gateway
      : facts.code === API_KEY_EXPIRED_ERROR_CODE
        ? "expired_key"
        : (blockingAttempt?.reason ?? credentialReason ?? facts.reason);
  if (reason === "rate_limit" && allowance) {
    return providerNoticeTitle(allowance);
  }
  const selected = requested
    ? attempts?.findLast((a) => a.provider === requested.provider && a.model === requested.model)
    : undefined;
  const resetAt =
    requested && attempts?.length ? selected?.rateLimitResetAt : facts.rateLimitResetAt;
  const now = Date.now();
  const explicitSeconds =
    reason === "server_error" && resetAt === undefined && ownCause && !attempts?.length
      ? parseRetryAfterErrorTiming(error, now)?.explicitSeconds
      : undefined;
  const providerResetAt =
    resetAt ?? (explicitSeconds === undefined ? undefined : now + explicitSeconds * 1000);
  const retryAt =
    reason === "rate_limit" || reason === "overloaded" || reason === "server_error"
      ? formatSharedRetryTime(providerResetAt, params.config)
      : undefined;
  return renderSharedProviderFailureCopy({
    reason,
    owner: audience === "owner",
    retryAt,
    checkWork:
      params.toolExecutionStarted ||
      (facts.rateLimitRetriesExhausted ?? 0) > 0 ||
      (facts.reason === "timeout" && reason !== "timeout"),
  });
}

function resolveCredentialReason(error: unknown) {
  const causes = collectErrorGraphCandidates(error, readErrorCauses);
  if (causes.some((c) => isProviderAuthError(c))) {
    return "missing_auth";
  }
  if (classifyOAuthRefreshFailureError(error)) {
    return "login_refresh";
  }
  return causes.some((c) => c instanceof CliCredentialRemovedError) ? "auth" : undefined;
}
