import {
  FREE_TIER_INLINE_TITLE,
  readProviderModelsTitle,
  readStoredRequestFailureId,
  readTypedProviderInlineTitle,
} from "../../../../../src/shared/provider-run-failure-shape.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  requestedFailureRecoveries,
  type RunFailureNotice,
  type RunFailurePresentation,
} from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import { formatUiErrorDetails } from "../../../lib/format-error.ts";
import { t } from "../../../lib/reactive/i18n.ts";

export const isSingleFailure = (repeatCount: number | undefined) => (repeatCount ?? 1) === 1;

export function readChatFallbackFailureText(summary: string) {
  const message = formatUiErrorDetails(formatWebUiIconErrorText(summary)).trim();
  const firstLine = message.split(/\r?\n/u, 1)[0] ?? "";
  return {
    message,
    title: firstLine || t("chat.recovery.failedTitle"),
    details: message.slice(firstLine.length).trim() || undefined,
  };
}

export function usesProviderModelRecovery(failure: RunFailureNotice) {
  const reason = failure.cause?.failoverReason;
  return reason === "rate_limit" || reason === "billing";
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

export function readRetiredChatFailureTitle(
  failure: RunFailureNotice,
  repeatCount?: number,
  retainedInline?: boolean,
  presentationForInline?: RunFailurePresentation,
) {
  if (retainedInline) {
    return (
      readCapabilityDependentInlineTitle(failure) ??
      readChatFailureTitle(failure, presentationForInline ?? failure.presentation)
    );
  }
  if (usesProviderModelRecovery(failure) || failure.cause?.rateLimitResetAt !== undefined) {
    return undefined;
  }
  const { cause, presentation, summaryAsTitle } = failure;
  if (cause?.code === HARNESS_UPDATE_REQUIRED_CODE) {
    if (!presentation) {
      return undefined;
    }
  } else if (cause) {
    const id = readStoredRequestFailureId(cause.failoverReason, cause.code);
    if (id) {
      if (!summaryAsTitle) {
        return readTypedProviderInlineTitle(id);
      }
      const modelsTitle = readProviderModelsTitle(id);
      if (
        modelsTitle &&
        presentation?.title &&
        !presentation.recoveries &&
        !presentation.description &&
        presentation.title !== modelsTitle
      ) {
        return undefined;
      }
    }
  }
  return !presentation?.description &&
    !requestedFailureRecoveries(presentation).some(
      (id) => id !== "retry" || isSingleFailure(repeatCount),
    )
    ? readChatFailureTitle(failure, presentation)
    : undefined;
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
