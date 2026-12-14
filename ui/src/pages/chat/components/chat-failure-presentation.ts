import {
  HARNESS_UPDATE_PRESENTATION,
  readProviderRunFailurePresentation,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  PROVIDER_FAILURE_DETAIL_SEPARATOR,
  type RunFailureNotice,
} from "../../../../../src/shared/run-failure-notice.js";
import type { ModelCatalogEntry } from "../../../api/types.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";

export function readChatFailurePresentation(
  failure: RunFailureNotice,
  catalog: ModelCatalogEntry[] | undefined,
  available?: { startNewSession: boolean; openModels: () => boolean; chooseModel: boolean },
) {
  const detail = failure.summary.split(PROVIDER_FAILURE_DETAIL_SEPARATOR, 2)[1];
  const resolved = resolveFailurePresentation(failure, catalog, available);
  return detail
    ? {
        ...resolved,
        title: resolved?.title ?? t("chat.recovery.failedTitle"),
        description: [resolved?.description, detail.replace(/\\(.)/gu, "$1")]
          .filter(Boolean)
          .join(" "),
      }
    : resolved;
}

function resolveFailurePresentation(
  failure: RunFailureNotice,
  catalog: ModelCatalogEntry[] | undefined,
  available?: { startNewSession: boolean; openModels: () => boolean; chooseModel: boolean },
) {
  const { cause, presentation, summaryAsTitle } = failure;
  if (summaryAsTitle && presentation?.recoveries) {
    return presentation;
  }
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
