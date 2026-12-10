import type { JSX } from "@solidjs/web";
import { SettingsToggleRow, type SettingIdentifier } from "../../components/solid/settings-ui.tsx";
import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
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
  const openedFromProgressMenu = () =>
    (props.preference === "chatShowTaskProgress" ||
      props.preference === "chatCollapseTaskProgress") &&
    document.location.hash === "#local.chatShowTaskProgress" &&
    new URLSearchParams(document.location.search).get("from") === "task-progress";
  let input: HTMLInputElement | undefined;
  let preserveFocus = false;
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
      inputRef={(element) => (input = element)}
      onFocus={(event) => {
        if (
          event.target === event.currentTarget &&
          props.preference === "chatShowTaskProgress" &&
          openedFromProgressMenu()
        ) {
          input?.focus({ preventScroll: true });
        }
      }}
      onFocusOut={(event) => {
        const control = input;
        if (!preserveFocus || !control || event.target !== control) {
          return;
        }
        preserveFocus = false;
        if (event.relatedTarget === null) {
          // Settings can detach and reinsert the same control during a save.
          queueMicrotask(() => {
            if (
              control.isConnected &&
              !control.disabled &&
              document.activeElement === document.body
            ) {
              control.focus({ preventScroll: true });
            }
          });
        }
      }}
      onChange={(enabled) => {
        if (input && document.activeElement === input && openedFromProgressMenu()) {
          preserveFocus = true;
          requestAnimationFrame(() => {
            preserveFocus = false;
          });
        }
        props.config.onAppearanceChange({ [props.preference]: enabled });
      }}
      onAct={(enabled) => props.onAct?.(enabled)}
      disabled={props.disabled}
    />
  );
}
