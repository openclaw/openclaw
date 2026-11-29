import type { JSX } from "@solidjs/web";
import { SettingsToggleRow, type SettingIdentifier } from "../../components/solid/settings-ui.tsx";
import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { isTaskProgressSettingsShortcut } from "../../lib/settings-target-arrival.ts";
import type { ConfigProps } from "./view-types.ts";

registerEnglishCatalog(registerPreferencesEnglish);

export function LocalToggleRow(props: {
  config: ConfigProps;
  /** The browser preference the row edits; its setting ID is `local.<preference>`. */
  preference:
    | "chatShowTaskProgress"
    | "chatCollapseTaskProgress"
    | "sidebarLiveActivity"
    | "sessionDeleteConfirm"
    | "lobsterPetVisits"
    | "lobsterPetSounds";
  title: string;
  hint: JSX.Element;
  extraDescription?: JSX.Element;
  disabled?: boolean;
  onAct?: (enabled: boolean) => void;
}) {
  const setting = (): SettingIdentifier => `local.${props.preference}`;
  return (
    <SettingsToggleRow
      setting={setting()}
      title={props.title}
      description={
        <>
          {props.hint}
          {props.extraDescription}
        </>
      }
      checked={props.config[props.preference]}
      onChange={(enabled) => {
        const id = setting();
        const input = document.activeElement;
        const keepFocus =
          (id === "local.chatShowTaskProgress" || id === "local.chatCollapseTaskProgress") &&
          isTaskProgressSettingsShortcut(document.location) &&
          input instanceof HTMLInputElement &&
          input.closest(".settings-row")?.id === id;
        if (keepFocus) {
          // A save can briefly detach this input. Only follow that write's focus loss;
          // moving to another control or leaving Settings must not take focus back.
          const onBlur = (event: FocusEvent) => {
            if (event.relatedTarget === null) {
              queueMicrotask(() => {
                if (
                  input.isConnected &&
                  !input.disabled &&
                  document.activeElement === document.body
                ) {
                  input.focus({ preventScroll: true });
                }
              });
            }
          };
          input.addEventListener("blur", onBlur, { once: true });
          requestAnimationFrame(() => input.removeEventListener("blur", onBlur));
        }
        props.config.onAppearanceChange({ [props.preference]: enabled });
      }}
      onAct={(enabled) => props.onAct?.(enabled)}
      disabled={props.disabled}
    />
  );
}
