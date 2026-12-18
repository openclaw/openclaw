import {
  HARNESS_UPDATE_PRESENTATION,
  readProviderRunFailurePresentation,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  type RunFailureNotice,
} from "../../../../../src/shared/run-failure-notice.js";
import type { ModelCatalogEntry } from "../../../api/types.ts";
import { getLocale } from "../../../lib/reactive/i18n.ts";
import { dictationSizeGuidance } from "../chat-dictation.ts";

export function readChatFailurePresentation(
  failure: RunFailureNotice,
  catalog: ModelCatalogEntry[] | undefined,
  available?: { startNewSession: boolean; openModels: () => boolean; chooseModel: boolean },
) {
  const { cause, presentation, summaryAsTitle } = failure;
  const recordingError = dictationSizeGuidance(cause?.providerRuntimeFailureKind);
  if (recordingError) {
    return { title: recordingError, recoveries: [] };
  }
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
