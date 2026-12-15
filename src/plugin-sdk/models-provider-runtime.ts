import {
  buildPreparedModelsProviderData,
  type ModelsProviderData,
} from "../auto-reply/reply/commands-models-catalog.js";

export {
  buildPreparedModelsProviderData,
  getModelsRuntimeChoices,
} from "../auto-reply/reply/commands-models-catalog.js";
export {
  formatModelsAvailableHeader,
  formatModelsAvailableHeaderAsync,
  MODEL_PICKER_CHANGED_MESSAGE,
  resolveModelsCommandReply,
} from "../auto-reply/reply/commands-models.js";
export type {
  ModelsProviderData,
  ModelsRuntimeChoice,
} from "../auto-reply/reply/commands-models-catalog.js";

export function buildModelsProviderData(
  ...args: Parameters<typeof buildPreparedModelsProviderData>
): Promise<ModelsProviderData> {
  return buildPreparedModelsProviderData(...args);
}
