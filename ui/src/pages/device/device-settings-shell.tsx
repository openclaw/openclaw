import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type {
  NativeDeviceSettingsCapability,
  NativeDeviceSettingsSnapshot,
} from "../../app/native-device-settings.ts";
import {
  LearnMoreLink,
  SettingsEmpty,
  SettingsPage,
  SettingsPageHeader,
  SettingsSection,
  SettingsUnavailable,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { projectNativeDeviceSettings } from "../../lib/reactive/application-native.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";

export function DeviceSettingsPageShell(props: {
  title: (snapshot: NativeDeviceSettingsSnapshot | null | undefined) => string;
  intro: (platform: NativeDeviceSettingsSnapshot["device"]["platform"] | undefined) => string;
  children: (
    snapshot: () => NativeDeviceSettingsSnapshot,
    capability: NativeDeviceSettingsCapability,
    revision: () => number,
  ) => JSX.Element;
}) {
  const capability = useApplication().nativeDeviceSettings;
  const projection = capability ? projectNativeDeviceSettings(capability) : null;
  const snapshot = () => projection?.read();
  const revision = () => projection?.revision() ?? 0;
  return (
    <>
      <SettingsPageHeader
        title={props.title(snapshot())}
        subtitle={
          <>
            {props.intro(snapshot()?.device.platform)}{" "}
            <LearnMoreLink
              url={`https://docs.openclaw.ai/platforms/${snapshot()?.device.platform ?? "macos"}`}
            />
          </>
        }
      />
      <SettingsWorkspace>
        <SettingsPage>
          <Show
            when={capability}
            fallback={
              <SettingsSection>
                <SettingsUnavailable message={t("configPage.deviceSettings.appOnly")} />
              </SettingsSection>
            }
          >
            {(activeCapability) => (
              <Show
                when={Boolean(snapshot())}
                fallback={<SettingsEmpty message={t("configPage.deviceSettings.loading")} />}
              >
                {props.children(() => snapshot()!, activeCapability(), revision)}
              </Show>
            )}
          </Show>
        </SettingsPage>
      </SettingsWorkspace>
    </>
  );
}
