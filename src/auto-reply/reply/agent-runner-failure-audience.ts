import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { classifyOAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { CliCredentialRemovedError } from "../../agents/cli-runner/auth-profile-preparation-error.js";
import {
  findCliTerminalStopError,
  findCliTimeoutError,
  isFailoverError,
} from "../../agents/failover-error.js";
import type { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import type { ReplyFallbackAttempt } from "../../agents/failover/user-copy.js";
import { isProviderAuthError } from "../../agents/model-auth-runtime-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { collectErrorGraphCandidates, readErrorCauses } from "../../infra/errors.js";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun } from "./queue/types.js";

export type ReplyFailureAudience = Pick<FollowupRun["run"], "senderIsOwner" | "ownerNumbers">;

type ExternalFailureConversationContext = Pick<
  TemplateContext,
  "ChatType" | "Provider" | "SessionKey" | "Surface"
>;

export function isNonDirectConversationContext(ctx: ExternalFailureConversationContext): boolean {
  const chatType = normalizeLowercaseStringOrEmpty(ctx.ChatType);
  return chatType === "group" || chatType === "channel";
}

const OPERATOR_PROVIDER_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "auth",
  "auth_permanent",
  "billing",
  "rate_limit",
  "overloaded",
  "server_error",
  "route_unavailable",
  "tls_certificate",
  "model_not_found",
]);

/**
 * Shared rooms can include people who do not run this gateway. Credential, billing,
 * limit and outage copy tells the reader to fix provider setup, which they cannot do
 * and often read as a problem with their own install. Without an owner list every sender
 * reads as a non-owner, the operator included, so unknown ownership keeps today's copy.
 */
export function resolveNonOwnerProviderFailureText(params: {
  error: unknown;
  facts: ReturnType<typeof resolveReplyFailoverFacts>;
  attempts?: readonly ReplyFallbackAttempt[];
  sessionCtx: ExternalFailureConversationContext;
  audience?: ReplyFailureAudience;
  config?: OpenClawConfig;
}): string | undefined {
  const { error, facts } = params;
  if (
    params.audience?.senderIsOwner !== false ||
    // Admission already excluded wildcards and owners on other channels.
    !params.audience.ownerNumbers?.length ||
    !isNonDirectConversationContext(params.sessionCtx) ||
    // CLI timeout and stop copy says whether work may already have run; keep it.
    findCliTimeoutError(error) !== undefined ||
    findCliTerminalStopError(error) !== undefined
  ) {
    return undefined;
  }
  // A fallback summary carries the last attempt's reason. An earlier billing or credential
  // failure still produces operator copy; earlier transient failures do not.
  const isProviderFailure =
    (facts.reason !== undefined && OPERATOR_PROVIDER_FAILURE_REASONS.has(facts.reason)) ||
    params.attempts?.some(
      (attempt) =>
        attempt.reason === "billing" ||
        attempt.reason === "auth" ||
        attempt.reason === "auth_permanent",
    ) ||
    classifyOAuthRefreshFailureError(error) !== null ||
    collectErrorGraphCandidates(error, readErrorCauses).some(
      (candidate) =>
        candidate instanceof CliCredentialRemovedError ||
        isProviderAuthError(candidate) ||
        (isFailoverError(candidate) && candidate.authProfileFailure !== undefined),
    );
  if (!isProviderFailure) {
    return undefined;
  }
  // Only a provider rate-limit reset promises a time when retrying will work.
  const soon = Date.now() + 60_000;
  const resetAt =
    facts.rateLimitResetAt ??
    params.attempts?.find(
      (attempt) => attempt.reason === "rate_limit" && (attempt.rateLimitResetAt ?? 0) > soon,
    )?.rateLimitResetAt;
  if (resetAt === undefined || !Number.isFinite(resetAt) || resetAt <= soon) {
    return "⚠️ This assistant is temporarily unavailable. Please try again later.";
  }
  let when: string;
  try {
    // Same shape as the provider reset time in the rate-limit copy.
    when = new Intl.DateTimeFormat(params.config?.ui?.prefs?.locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone: params.config?.agents?.defaults?.userTimezone,
    }).format(resetAt);
  } catch {
    // Invalid saved display preferences must not hide the reset time.
    when = new Date(resetAt).toISOString();
  }
  return `⚠️ This assistant is temporarily unavailable. Please try again after ${when}.`;
}
