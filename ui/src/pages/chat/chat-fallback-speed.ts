import type { FastMode } from "../../api/types.ts";
import { t, translateActive } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";

registerChatComposerEnglish();
registerModelControlsEnglish();

export function fallbackSpeedLabel(mode: FastMode | undefined) {
  if (mode === undefined) {
    return undefined;
  }
  const speed =
    mode === "auto"
      ? (translateActive("quickSettings.model.fastModes.auto") ?? "Auto")
      : t(
          mode === "ultrafast"
            ? "chat.modelControls.ultrafast"
            : mode
              ? "chat.modelControls.fast"
              : "chat.modelControls.standard",
        );
  return t("chat.composer.fallbackSpeed", { speed });
}
