import { readProviderRunFailureShape } from "../../../../../src/shared/provider-run-failure-shape.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  type RunFailureNotice,
  type RunFailurePresentation,
} from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import { t } from "../../../lib/reactive/i18n.ts";

export const isSingleFailure = (repeatCount: number | undefined) => (repeatCount ?? 1) === 1;

export function usesProviderModelRecovery(failure: RunFailureNotice) {
  const reason = failure.cause?.failoverReason;
  return reason === "rate_limit" || reason === "billing";
}

export function requestedFailureRecoveries(presentation: RunFailurePresentation | undefined) {
  return presentation ? (presentation.recoveries ?? []) : (["retry"] as const);
}

const possibleRecovery = { openModelsAvailable: () => true, chooseModelAvailable: true };

export function readRetiredChatFailureTitle(failure: RunFailureNotice, repeatCount?: number) {
  if (usesProviderModelRecovery(failure) || failure.cause?.rateLimitResetAt !== undefined) {
    return undefined;
  }
  const { cause, presentation, summaryAsTitle } = failure;
  if (cause?.code === HARNESS_UPDATE_REQUIRED_CODE) {
    if (!presentation) {
      return undefined;
    }
  } else if (cause) {
    const shape = readProviderRunFailureShape(cause, possibleRecovery);
    if (!summaryAsTitle && shape) {
      return shape.kind === "text" ? shape.title : undefined;
    }
    if (
      shape &&
      shape.kind !== "text" &&
      shape.modelsTitle &&
      presentation?.title &&
      !presentation.description &&
      presentation.title !== shape.modelsTitle
    ) {
      return undefined;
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
