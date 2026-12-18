import {
  FREE_TIER_INLINE_TITLE,
  readProviderModelsTitle,
  readStoredRequestFailureId,
} from "../../../../../src/shared/provider-run-failure-shape.js";
import type {
  RunFailureNotice,
  RunFailurePresentation,
} from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import { t } from "../../../lib/reactive/i18n.ts";

export const isSingleFailure = (repeatCount: number | undefined) => (repeatCount ?? 1) === 1;

export function usesProviderModelRecovery(failure: RunFailureNotice) {
  const reason = failure.cause?.failoverReason;
  return reason === "rate_limit" || reason === "billing";
}

export function hasChatFailureGuidance(failure: RunFailureNotice): boolean {
  const id = readStoredRequestFailureId(failure.cause?.failoverReason, failure.cause?.code);
  return Boolean(id && readProviderModelsTitle(id));
}

export function readCapabilityDependentInlineTitle(failure: RunFailureNotice) {
  if (
    !failure.summaryAsTitle &&
    failure.cause?.code === "free_tier_client_restricted" &&
    failure.cause.rateLimitResetAt === undefined
  ) {
    return FREE_TIER_INLINE_TITLE;
  }
  return undefined;
}

export function readChatFailureTitle(
  failure: RunFailureNotice,
  presentation: RunFailurePresentation | undefined,
) {
  if (presentation) {
    return presentation.title;
  }
  const { summaryAsTitle, summary } = failure;
  const curated = summaryAsTitle
    ? formatWebUiIconErrorText(summary).trim().split(/\r?\n/u, 1)[0]
    : undefined;
  return curated && curated.length <= 240 ? curated : t("chat.recovery.failedTitle");
}
