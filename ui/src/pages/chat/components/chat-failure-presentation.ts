import {
  HARNESS_UPDATE_PRESENTATION,
  readProviderRunFailurePresentation,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  type RunFailureNotice,
  type RunFailurePresentation,
} from "../../../../../src/shared/run-failure-notice.js";
import type { ModelCatalogEntry } from "../../../api/types.ts";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";

export const isSingleFailure = (repeatCount: number | undefined) => (repeatCount ?? 1) === 1;

export function usesProviderModelRecovery(failure: RunFailureNotice) {
  const reason = failure.cause?.failoverReason;
  return reason === "rate_limit" || reason === "billing";
}

export function requestedFailureRecoveries(presentation: RunFailurePresentation | undefined) {
  return presentation ? (presentation.recoveries ?? []) : (["retry"] as const);
}

export function readChatFailurePresentation(
  failure: RunFailureNotice,
  catalog: ModelCatalogEntry[] | undefined,
  available?: { startNewSession: boolean; openModels: () => boolean; chooseModel: boolean },
) {
  const { cause, presentation, summaryAsTitle } = failure;
  if (cause?.code === HARNESS_UPDATE_REQUIRED_CODE) {
    return presentation ?? (available?.startNewSession ? HARNESS_UPDATE_PRESENTATION : undefined);
  }
  if (!cause) {
    return presentation;
  }
  const provider = catalog?.find((row) => row.provider === cause.provider)?.providerName;
  const model = catalog?.find((row) => row.provider === cause.provider && row.id === cause.model);
  const modelName = model?.name !== model?.id ? model?.name : undefined;
  const rendered = readProviderRunFailurePresentation(cause, {
    names: {
      provider: provider !== cause.provider ? provider : undefined,
      model: modelName,
    },
    openModelsAvailable: available?.openModels,
    chooseModelAvailable: available?.chooseModel,
    locale: getLocale(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  if (summaryAsTitle) {
    const description = presentation?.title;
    return rendered?.recoveries?.includes("open_models") &&
      !presentation?.description &&
      description &&
      description !== rendered.title
      ? { ...rendered, description }
      : presentation;
  }
  if (!rendered) {
    return presentation;
  }
  return {
    ...rendered,
    description:
      cause.failoverReason === "rate_limit" && cause.rateLimitResetAt === undefined && !modelName
        ? (presentation?.description ?? rendered.description)
        : rendered.description,
    details: presentation?.details,
  };
}

const possibleRecovery = { startNewSession: true, openModels: () => true, chooseModel: true };

export function isTextOnlyChatFailure(
  failure: RunFailureNotice,
  repeatCount: number | undefined,
  catalog: ModelCatalogEntry[] | undefined,
) {
  if (usesProviderModelRecovery(failure) || failure.cause?.rateLimitResetAt !== undefined) {
    return false;
  }
  const presentation = readChatFailurePresentation(failure, catalog, possibleRecovery);
  return (
    !presentation?.description &&
    !requestedFailureRecoveries(presentation).some(
      (id) => id !== "retry" || isSingleFailure(repeatCount),
    )
  );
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
