import type { FastMode } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";
import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";

registerChatComposerEnglish();
registerModelControlsEnglish();
registerPreferencesEnglish();

export function fallbackSpeedLabel(mode: FastMode | undefined) {
  if (mode === undefined) {
    return undefined;
  }
  const speed = t(
    mode === "auto"
      ? "quickSettings.model.fastModes.auto"
      : mode === "ultrafast"
        ? "chat.modelControls.ultrafast"
        : mode
          ? "chat.modelControls.fast"
          : "chat.modelControls.standard",
  );
  return t("chat.composer.fallbackSpeed", { speed });
}
