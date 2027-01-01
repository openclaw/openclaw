import { action, createMemo, createOptimistic, Errored, Loading, Show, For } from "solid-js";
import type { ServerUiPrefProvenance } from "../../app/server-prefs.ts";
import {
  normalizeCatalogOpenTarget,
  normalizeChatMessageMaxWidth,
  normalizeChatFollowUpMode,
  normalizeChatSendShortcut,
} from "../../app/settings-contract.ts";
import { Picker } from "../../components/select-picker.ts";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import {
  SettingsRow,
  SettingsSegmented,
  SettingsToggleRow,
  type SettingIdentifier,
} from "../../components/solid/settings-ui.tsx";
import { SUPPORTED_LOCALES, type Locale } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { liveValue } from "../../lib/reactive/live-value.ts";
import { DictationEngineSettings } from "./dictation-engine-settings.tsx";
import { LocalToggleRow } from "./local-toggle-row.tsx";
import { APPEARANCE_SETTINGS_TARGET_IDS } from "./route-data.ts";
import { SessionObserverSettings } from "./session-observer-settings-view.tsx";
import { SettingsSectionHeader } from "./settings-section-header.tsx";
import type { ConfigProps } from "./view-types.ts";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerSettingsEnglish);

function languageLabel(locale: Locale) {
  const key = locale.replace(/-([a-zA-Z])/g, (_, character) => character.toUpperCase());
  return t(`languages.${key}`);
}

export { LobsterPetSection } from "./view-appearance-lobster.tsx";
function serverUiPrefProvenanceHint(provenance: ServerUiPrefProvenance): string {
  if (provenance === "profile") {
    return t("configView.profileSyncedHint");
  }
  if (provenance === "device-local") {
    return t("quickSettings.personal.browserOnly");
  }
  if (provenance === "pending") {
    return t("configView.syncPendingHint");
  }
  return t("configView.syncedHint");
}
export function serverUiPrefsScopeHint(provenances: readonly ServerUiPrefProvenance[]): string {
  for (const provenance of ["pending", "device-local", "profile"] as const) {
    if (provenances.includes(provenance)) {
      return serverUiPrefProvenanceHint(provenance);
    }
  }
  return serverUiPrefProvenanceHint("synced");
}
export function LanguageRow(props: ConfigProps) {
  return (
    <div id={APPEARANCE_SETTINGS_TARGET_IDS.language}>
      <SettingsRow
        setting="local.locale"
        title={t("quickSettings.language")}
        control={
          <Picker
            params={{
              label: t("quickSettings.language"),
              value: props.localeOverride ?? "system",
              options: [
                {
                  value: "system",
                  label: `${t("common.system")} (${languageLabel(props.systemLocale)})`,
                },
                ...SUPPORTED_LOCALES.map((value) => ({ value, label: languageLabel(value) })),
              ],
              showOptionTooltips: false,
              onChange: (value) =>
                props.onLocaleChange(SUPPORTED_LOCALES.find((locale) => locale === value)),
            }}
          />
        }
      />
    </div>
  );
}
function MediaDeviceField(props: {
  config: ConfigProps;
  kind: "microphone" | "camera";
  setting: SettingIdentifier;
}) {
  const state = createMemo(() => props.config[props.kind]);
  const title = createMemo(() => t(`chat.composer.${props.kind}Input`));
  const onSelect = () =>
    props.kind === "microphone" ? props.config.onMicrophoneSelect : props.config.onCameraSelect;
  const [selectedDeviceId, setSelectedDeviceId] = createOptimistic(
    () => state()?.selectedDeviceId.trim() ?? "",
  );
  const [selectingCamera, setSelectingCamera] = createOptimistic(false);
  const selectCamera = action(function* (deviceId: string, completion: Promise<void> | undefined) {
    setSelectedDeviceId(deviceId);
    setSelectingCamera(true);
    yield completion?.catch(() => {});
  });
  const selectOptions = createMemo(() => {
    const devices = state()?.devices ?? [];
    return [
      {
        label: t(
          props.kind === "microphone"
            ? "chat.composer.systemDefaultMicrophone"
            : "chat.composer.systemDefaultCamera",
        ),
        value: "",
      },
      ...devices.map((device) => ({
        label: device.label,
        value: device.deviceId,
      })),
      ...(selectedDeviceId() && !devices.some((device) => device.deviceId === selectedDeviceId())
        ? [
            {
              label: t(`chat.composer.${props.kind}Fallback`, {
                number: String(devices.length + 1),
              }),
              value: selectedDeviceId(),
            },
          ]
        : []),
    ];
  });
  let requestedState: ReturnType<typeof state>;
  const requestAccess = () => {
    const current = state();
    if (requestedState === current || !current?.permissionRequired) {
      return;
    }
    requestedState = current;
    (props.kind === "microphone"
      ? props.config.onMicrophoneRefresh
      : props.config.onCameraRefresh)?.();
  };
  const discovery = createMemo(
    () => ({ promise: state()?.discovery, selection: state()?.selection }),
    {
      equals: (previous, next) =>
        previous.promise === next.promise && previous.selection === next.selection,
    },
  );
  return (
    <Show when={state() && onSelect()}>
      <SettingsRow
        setting={props.setting}
        title={title()}
        description={
          <>
            <Show when={!selectingCamera()}>
              <Show when={discovery()} keyed>
                {(request) => {
                  const ready = createMemo(async () => {
                    await request.selection;
                    const issue = await request.promise;
                    if (issue) {
                      throw new Error(issue);
                    }
                    return true;
                  });
                  return (
                    <Errored
                      fallback={(error) => <span role="alert">{formatUiError(error())}</span>}
                    >
                      <Loading fallback={null}>
                        {ready() &&
                          state()?.devices.length === 0 &&
                          t(
                            props.kind === "microphone"
                              ? "chat.composer.noMicrophones"
                              : "chat.composer.noCameras",
                          )}
                      </Loading>
                    </Errored>
                  );
                }}
              </Show>
            </Show>
          </>
        }
        control={
          <select
            class="settings-select settings-select--media-device"
            data-settings-microphone={props.kind === "microphone" ? "" : undefined}
            data-settings-camera={props.kind === "camera" ? "" : undefined}
            aria-label={title()}
            value={selectedDeviceId()}
            onPointerDown={(event) => {
              if (event.button === 0) {
                requestAccess();
              }
            }}
            onKeyDown={(event) => {
              if (["Enter", " ", "ArrowDown", "ArrowUp", "F4"].includes(event.key)) {
                requestAccess();
              }
            }}
            onChange={(event) => {
              const deviceId = event.currentTarget.value;
              if (props.kind === "camera") {
                void selectCamera(deviceId, props.config.onCameraSelect?.(deviceId));
              } else {
                props.config.onMicrophoneSelect?.(deviceId);
              }
            }}
          >
            <For each={selectOptions()} keyed={(option) => option.value}>
              {(option) => (
                <option value={option().value} selected={option().value === selectedDeviceId()}>
                  {option().label}
                </option>
              )}
            </For>
          </select>
        }
      />
    </Show>
  );
}
export function ChatPreferencesSection(props: ConfigProps) {
  const followUpSelection = createMemo(() => props.chatFollowUpMode ?? "server");
  const serverQueueMode = createMemo(() => props.serverQueueMode ?? t("chat.followUpModeLoading"));
  const followUpDescription = () =>
    props.chatFollowUpMode
      ? t("chat.followUpModeOverriding", {
          mode: serverQueueMode(),
        })
      : undefined;
  const messageWidth = createMemo(() => props.chatMessageMaxWidth ?? "");
  const sendShortcutProvenance = () => serverUiPrefProvenanceHint(props.chatSendShortcutProvenance);
  const followUpProvenance = () => serverUiPrefProvenanceHint(props.chatFollowUpModeProvenance);

  return (
    <section id={APPEARANCE_SETTINGS_TARGET_IDS.chat} class="settings-section">
      <SettingsSectionHeader title={t("configView.chatPrefs.title")} />
      <div class="settings-group">
        <SettingsRow
          setting="local.chatSendShortcut"
          title={t("chat.sendShortcut")}
          description={
            <>
              {t("chat.sendShortcutHint")}
              <br />
              {sendShortcutProvenance()}
            </>
          }
          stackedOnNarrow={true}
          control={
            <SettingsSegmented
              value={props.chatSendShortcut}
              ariaLabel={t("chat.sendShortcut")}
              options={[
                {
                  value: "enter",
                  label: t("chat.sendShortcutEnter"),
                  testId: "send-shortcut-enter",
                },
                {
                  value: "modifier-enter",
                  label: t("chat.sendShortcutModifierEnter"),
                  testId: "send-shortcut-modifier-enter",
                },
              ]}
              onChange={(value) =>
                props.onAppearanceChange({
                  chatSendShortcut: normalizeChatSendShortcut(value),
                })
              }
            />
          }
        />
        <SettingsRow
          setting="local.chatFollowUpMode"
          title={t("chat.followUpMode")}
          description={
            <span class="settings-follow-up-status">
              {followUpProvenance()}
              <br />
              {followUpDescription()}{" "}
              {props.chatFollowUpModeOverridden ? (
                <button
                  type="button"
                  class="settings-row__desc-action"
                  onClick={() => props.resetChatFollowUpMode()}
                >
                  {t("chat.followUpModeReset")}
                </button>
              ) : undefined}
            </span>
          }
          control={
            <>
              <SettingsSelect
                data-settings-follow-up-mode
                aria-label={t("chat.followUpMode")}
                value={followUpSelection()}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  props.onAppearanceChange({
                    chatFollowUpMode:
                      value === "server" ? undefined : normalizeChatFollowUpMode(value),
                  });
                }}
                options={[
                  {
                    value: "server",
                    label: t("chat.followUpModeServer", { mode: serverQueueMode() }),
                  },
                  { value: "steer", label: t("chat.followUpModeSteer") },
                  { value: "queue", label: t("chat.followUpModeQueue") },
                ]}
              />
            </>
          }
        />
        <SettingsRow
          setting="local.chatMessageMaxWidth"
          title={t("configView.chatPrefs.messageWidth")}
          description={t("configView.chatPrefs.messageWidthHint")}
          stackedOnNarrow={true}
          control={
            <>
              <input
                class="settings-input"
                data-settings-chat-message-width
                aria-label={t("configView.chatPrefs.messageWidth")}
                type="text"
                spellcheck="false"
                placeholder="48rem"
                ref={liveValue(messageWidth, (input) => input.setCustomValidity(""))}
                onChange={(event) => {
                  const input = event.currentTarget;
                  const normalized = normalizeChatMessageMaxWidth(input.value);
                  if (input.value.trim() && !normalized) {
                    input.setCustomValidity(t("configView.chatPrefs.messageWidthInvalid"));
                    input.reportValidity();
                    return;
                  }
                  input.setCustomValidity("");
                  input.value = normalized ?? "";
                  props.onAppearanceChange({
                    chatMessageMaxWidth: normalized,
                  });
                }}
              />
              <button
                type="button"
                class="btn btn--sm"
                aria-describedby="local.chatMessageMaxWidth-title"
                disabled={!messageWidth()}
                onClick={() => props.onAppearanceChange({ chatMessageMaxWidth: undefined })}
              >
                {t("common.reset")}
              </button>
            </>
          }
        />
        <LocalToggleRow
          config={props}
          preference="chatShowTaskProgress"
          title={t("configView.chatPrefs.showTaskProgress")}
          hint={t("configView.chatPrefs.showTaskProgressHint")}
        />
        <LocalToggleRow
          config={props}
          preference="chatCollapseTaskProgress"
          title={t("configView.chatPrefs.collapseTaskProgress")}
          hint={t("configView.chatPrefs.collapseTaskProgressHint")}
          disabled={!props.chatShowTaskProgress}
        />
        <SettingsRow
          setting="local.catalogOpenTarget"
          title={t("chat.catalogOpenTarget")}
          stackedOnNarrow={true}
          control={
            <SettingsSegmented
              value={props.catalogOpenTarget}
              ariaLabel={t("chat.catalogOpenTarget")}
              options={[
                { value: "viewer", label: t("chat.catalogOpenTargetViewer") },
                { value: "terminal", label: t("chat.catalogOpenTargetTerminal") },
              ]}
              onChange={(value) =>
                props.onAppearanceChange({
                  catalogOpenTarget: normalizeCatalogOpenTarget(value),
                })
              }
            />
          }
        />
        <SettingsRow
          setting="local.openGitHubLinksExternally"
          title={t("configView.chatPrefs.githubLinks")}
          stackedOnNarrow={true}
          control={
            <SettingsSegmented
              value={props.openGitHubLinksExternally ? "github" : "reader"}
              ariaLabel={t("configView.chatPrefs.githubLinks")}
              options={[
                { value: "reader", label: t("configView.chatPrefs.githubReader") },
                { value: "github", label: t("configView.chatPrefs.githubWebsite") },
              ]}
              onReselect={() =>
                props.onAppearanceChange({
                  openGitHubLinksExternally: props.openGitHubLinksExternally,
                })
              }
              onChange={(value) =>
                props.onAppearanceChange({ openGitHubLinksExternally: value === "github" })
              }
            />
          }
        />
        <SettingsToggleRow
          setting="local.openLinksExternally"
          title={t("configView.chatPrefs.openLinksExternally")}
          description={t("configView.chatPrefs.openLinksExternallyHint")}
          checked={props.openLinksExternally}
          onChange={(enabled) =>
            props.onAppearanceChange({
              openLinksExternally: enabled,
            })
          }
        />
      </div>
    </section>
  );
}
export function MediaDevicesSection(props: ConfigProps) {
  return (
    <section id={APPEARANCE_SETTINGS_TARGET_IDS.devices} class="settings-section">
      <SettingsSectionHeader title={t("configView.chatPrefs.devices")} />
      <div class="settings-group">
        <MediaDeviceField
          config={props}
          kind="microphone"
          setting="local.realtimeTalkInputDeviceId"
        />
        <MediaDeviceField config={props} kind="camera" setting="local.realtimeTalkVideoDeviceId" />
        <DictationEngineSettings
          engine={props.dictationEngine ?? "device"}
          onChange={(engine) =>
            props.onAppearanceChange({
              dictationEngine: engine === "gateway" ? engine : undefined,
            })
          }
        />
      </div>
    </section>
  );
}
export function SidebarPreferencesSection(
  props: ConfigProps & { sectionRef?: (element: HTMLElement) => void },
) {
  const catalogLabelsScope = createMemo(() => props.hiddenSessionCatalogLabels.scope);
  const hiddenCatalogIds = createMemo(() => [...props.hiddenSessionCatalogIds].toSorted());

  return (
    <section
      ref={(element) => props.sectionRef?.(element)}
      id={APPEARANCE_SETTINGS_TARGET_IDS.sidebar}
      class="settings-section"
      onFocusIn={() => props.onAppearanceDataNeeded?.()}
    >
      <SettingsSectionHeader title={t("configView.sidebarPrefs.title")} />
      <div class="settings-group">
        <LocalToggleRow
          config={props}
          preference="sidebarLiveActivity"
          title={t("configView.sidebarPrefs.liveActivity")}
          hint={t("configView.sidebarPrefs.liveActivityHint")}
        />
        <LocalToggleRow
          config={props}
          preference="sessionDeleteConfirm"
          title={t("configView.sidebarPrefs.deleteConfirm")}
          hint={t("configView.sidebarPrefs.deleteConfirmHint")}
        />
      </div>
      <SessionObserverSettings config={props} />
      {hiddenCatalogIds().length > 0 ? (
        <>
          <div class="settings-section__header settings-section__header--subsection">
            <h3 class="settings-section__heading">{t("chat.sidebar.hiddenSessionSections")}</h3>
          </div>
          <div class="settings-group">
            <For each={hiddenCatalogIds()}>
              {(catalogId) => (
                <SettingsRow
                  setting={`appearance.hiddenSessionSections.${catalogId}`}
                  title={
                    <Errored fallback={(_error) => <>{catalogId}</>}>
                      <Loading on={catalogLabelsScope()} fallback={catalogId}>
                        {props.hiddenSessionCatalogLabels.read().get(catalogId) ?? catalogId}
                      </Loading>
                    </Errored>
                  }
                  control={
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={() => props.setSessionCatalogHidden(catalogId, false)}
                    >
                      {t("chat.sidebar.showSessionSection")}
                    </button>
                  }
                />
              )}
            </For>
          </div>
        </>
      ) : undefined}
    </section>
  );
}
