import { For, Show } from "solid-js";
import { titleForRoute } from "../../app-navigation.ts";
import type {
  NativeDeviceSettingsCapability,
  NativeDeviceSettingsSnapshot,
} from "../../app/native-device-settings.ts";
import { Icon } from "../../components/solid/icon.tsx";
import {
  SettingsRow,
  SettingsSection,
  SettingsSegmented,
  SettingsStatus,
  SettingsToggleRow,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { DeviceSettingsPageShell } from "./device-settings-shell.tsx";

registerEnglishCatalog(registerSettingsEnglish);

function Permissions(props: {
  snapshot: NativeDeviceSettingsSnapshot;
  capability: NativeDeviceSettingsCapability;
}) {
  const location = () => props.snapshot.permissions.location;
  const preciseEditable = () =>
    location()?.preciseEditable ?? props.snapshot.device.platform === "macos";
  return (
    <>
      <Show when={props.snapshot.permissions.entries.length > 0}>
        <SettingsSection title={t("configPage.deviceSettings.systemAccess")}>
          <For each={props.snapshot.permissions.entries} keyed={(entry) => entry.id}>
            {(permission) => {
              const permissionTitle = () =>
                t(`configPage.deviceSettings.permissions.${permission().id}.title`);
              const requestableBinaryPermission = () =>
                props.snapshot.device.platform === "macos" &&
                ["screenRecording", "accessibility", "eventPosting"].includes(permission().id) &&
                permission().status === "notDetermined";
              return (
                <SettingsRow
                  setting={`device.permissions.${permission().id}`}
                  title={permissionTitle()}
                  description={t(`configPage.deviceSettings.permissions.${permission().id}.hint`)}
                  stackedOnNarrow
                  control={
                    <div class="settings-permission-control">
                      <SettingsStatus
                        kind="muted"
                        dot={false}
                        label={
                          <>
                            <Show when={permission().status === "granted"}>
                              <span class="settings-permission-check" aria-hidden="true">
                                <Icon name="check" />
                              </span>
                            </Show>
                            {t(
                              `configPage.deviceSettings.permissionStatuses.${requestableBinaryPermission() ? "notGranted" : permission().status}`,
                            )}
                          </>
                        }
                      />
                      <Show
                        when={permission().status === "notDetermined"}
                        fallback={
                          <Show when={permission().status === "denied"}>
                            <button
                              type="button"
                              class="btn"
                              aria-label={`${t("configPage.deviceSettings.openSystemSettings")}: ${permissionTitle()}`}
                              onClick={() => props.capability.openSystemSettings(permission().id)}
                            >
                              {t("configPage.deviceSettings.openSystemSettings")}
                            </button>
                          </Show>
                        }
                      >
                        <button
                          type="button"
                          class="btn"
                          aria-label={`${t("configPage.deviceSettings.grant")}: ${permissionTitle()}`}
                          onClick={() => props.capability.requestPermission(permission().id)}
                        >
                          {t("configPage.deviceSettings.grant")}
                        </button>
                      </Show>
                      <Show when={requestableBinaryPermission()}>
                        <button
                          type="button"
                          class="btn settings-permission-recovery"
                          aria-label={`${t("configPage.deviceSettings.openSystemSettings")}: ${permissionTitle()}`}
                          onClick={() => props.capability.openSystemSettings(permission().id)}
                        >
                          {t("configPage.deviceSettings.openSystemSettings")}
                        </button>
                      </Show>
                    </div>
                  }
                />
              );
            }}
          </For>
        </SettingsSection>
      </Show>
      <Show when={Boolean(location())}>
        <SettingsSection title={t("configPage.deviceSettings.location")}>
          <SettingsRow
            setting="device.permissions.location.mode"
            title={t("configPage.deviceSettings.locationAccess")}
            description={
              <>
                {t("configPage.deviceSettings.locationHint")}
                <Show when={props.snapshot.device.platform === "macos"}>
                  {" "}
                  {t("configPage.deviceSettings.locationAlwaysHint")}
                </Show>
              </>
            }
            stackedOnNarrow
            control={
              <SettingsSegmented
                value={location()!.mode}
                ariaLabel={t("configPage.deviceSettings.locationAccess")}
                options={["off", "whileUsing", "always"].map((value) => ({
                  value,
                  label: t(`configPage.deviceSettings.locationModes.${value}`),
                }))}
                onChange={(value) => void props.capability.set("permissions.location.mode", value)}
              />
            }
          />
          <Show
            when={preciseEditable()}
            fallback={
              <SettingsRow
                info
                title={t("configPage.deviceSettings.preciseLocation")}
                description={t("configPage.deviceSettings.preciseLocationReadOnlyHint")}
                stackedOnNarrow
                control={
                  <div class="settings-permission-control">
                    <SettingsStatus
                      kind="muted"
                      dot={false}
                      label={t(
                        location()!.precise
                          ? "configPage.deviceSettings.preciseLocationStatuses.enabled"
                          : "configPage.deviceSettings.preciseLocationStatuses.disabled",
                      )}
                    />
                    <button
                      type="button"
                      class="btn"
                      aria-label={`${t("configPage.deviceSettings.openSettings")}: ${t("configPage.deviceSettings.preciseLocation")}`}
                      onClick={() => props.capability.openSystemSettings("location")}
                    >
                      {t("configPage.deviceSettings.openSettings")}
                    </button>
                  </div>
                }
              />
            }
          >
            <SettingsToggleRow
              setting="device.permissions.location.precise"
              title={t("configPage.deviceSettings.preciseLocation")}
              description={t("configPage.deviceSettings.preciseLocationHint")}
              checked={location()!.precise}
              disabled={location()!.mode === "off"}
              onChange={(value) => void props.capability.set("permissions.location.precise", value)}
            />
          </Show>
        </SettingsSection>
      </Show>
      <Show when={props.snapshot.capabilities?.activeComputerPresenceEnabled !== undefined}>
        <SettingsSection title={t("configPage.deviceSettings.privacy")}>
          <SettingsToggleRow
            setting="device.capabilities.activeComputerPresenceEnabled"
            title={t("configPage.deviceSettings.activePresence")}
            description={t("configPage.deviceSettings.activePresenceHint")}
            checked={props.snapshot.capabilities?.activeComputerPresenceEnabled ?? false}
            onChange={(value) =>
              void props.capability.set("capabilities.activeComputerPresenceEnabled", value)
            }
          />
        </SettingsSection>
      </Show>
    </>
  );
}

export function DevicePermissionsPage() {
  return (
    <openclaw-device-permissions-page>
      <DeviceSettingsPageShell
        title={() => titleForRoute("device-permissions", t)}
        intro={(platform) =>
          t(
            platform === "macos"
              ? "configPage.deviceSettings.permissionsIntro"
              : "configPage.deviceSettings.permissionsIntroIos",
          )
        }
      >
        {(current, capability) => <Permissions snapshot={current()} capability={capability} />}
      </DeviceSettingsPageShell>
    </openclaw-device-permissions-page>
  );
}
