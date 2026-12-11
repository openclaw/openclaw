import { action, createMemo, createOptimistic, For, refresh, Show } from "solid-js";
import type {
  NativeDeviceSettingsCapability,
  NativeDeviceSettingsSnapshot,
} from "../../app/native-device-settings.ts";
import { SettingsSection, SettingsToggleRow } from "../../components/solid/settings-ui.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { SettingsSelectRow } from "./settings-select-row.tsx";

const voiceToggles = [
  "wakeEnabled",
  "wakeTriggersTalkMode",
  "pushToTalkEnabled",
  "talkShiftToStopEnabled",
  "talkPhaseSoundsEnabled",
  "realtimeRelayEnabled",
  "triggerChime",
  "sendChime",
  "talkEnabled",
  "talkButtonEnabled",
  "talkBackgroundEnabled",
  "speakerphoneEnabled",
] as const;

const chimeToggles = [
  "talkStartChimeEnabled",
  "talkEndChimeEnabled",
  "talkReplyChimeEnabled",
] as const;
type ChimeToggle = (typeof chimeToggles)[number];
type VoiceToggle = (typeof voiceToggles)[number] | ChimeToggle;
type VoiceControlProps = {
  scope: { capability: NativeDeviceSettingsCapability; retired: Promise<void> };
  snapshot: NativeDeviceSettingsSnapshot;
  isCurrent: () => boolean;
};

function createVoiceEdit<T extends boolean | string | null>(
  props: VoiceControlProps,
  key: () => `voice.${VoiceToggle}` | "voice.microphone",
  read: () => T,
) {
  const [value, setValue] = createOptimistic(read);
  const [saving, setSaving] = createOptimistic(false);
  let supersede: (() => void) | undefined;
  const present = action(function* (pending: Promise<void>, desired: T, current: () => boolean) {
    if (current()) {
      setValue(() => desired);
      setSaving(true);
    }
    yield pending;
    if (current()) {
      // Native already accepted and published its result; no second host request.
      yield refresh(value);
    }
  });
  function submit(desired: T) {
    if (!props.isCurrent()) {
      return;
    }
    const settlement = Promise.withResolvers<void>();
    const superseded = Promise.withResolvers<void>();
    // A newer edit retires only the old optimistic layer, never its native write.
    supersede?.();
    supersede = superseded.resolve;
    const current = () => props.isCurrent() && supersede === superseded.resolve;
    const pending = Promise.race([settlement.promise, props.scope.retired, superseded.promise]);
    void props.scope.capability.set(key(), desired, (error) =>
      error ? settlement.reject(error) : settlement.resolve(),
    );
    // Admit the native write before joining its optimistic presentation.
    void Promise.resolve()
      .then(() => present(pending, desired, current))
      .catch((error: unknown) => {
        if (current()) {
          showToast({ severity: "error", message: formatUiError(error) });
        }
      });
  }
  return { value, saving, submit };
}

function VoiceWriteStatus(props: { saving: boolean }) {
  return (
    <Show when={props.saving}>
      <span class="muted" role="status">
        {t("common.saving")}
      </span>
    </Show>
  );
}

function VoiceToggleRow(props: VoiceControlProps & { toggle: VoiceToggle }) {
  const voice = () => props.snapshot.voice;
  const replyUnavailable = () =>
    props.toggle === "talkReplyChimeEnabled" && !voice().talkReplyChimeAvailable;
  const edit = createVoiceEdit(
    props,
    () => `voice.${props.toggle}`,
    () => voice()[props.toggle] ?? false,
  );
  return (
    <>
      <SettingsToggleRow
        setting={`device.voice.${props.toggle}`}
        title={t(`configPage.deviceTalk.${props.toggle}`)}
        checked={!replyUnavailable() && edit.value()}
        disabled={
          replyUnavailable() ||
          (props.toggle === "wakeEnabled" && !voice().supported && !voice().wakeEnabled)
        }
        description={
          props.toggle === "wakeEnabled" && !voice().supported
            ? t(
                props.snapshot.device.platform === "macos"
                  ? "configPage.deviceTalk.unsupported"
                  : "configPage.deviceTalk.unsupportedDevice",
              )
            : replyUnavailable()
              ? t("configPage.deviceTalk.talkReplyChimeLiveHint")
              : props.toggle === "realtimeRelayEnabled"
                ? t("configPage.deviceTalk.realtimeRelayHint")
                : undefined
        }
        onChange={(value) => {
          if (!replyUnavailable()) {
            edit.submit(value);
          }
        }}
      />
      <VoiceWriteStatus saving={edit.saving()} />
    </>
  );
}

function VoiceMicrophoneRow(props: VoiceControlProps) {
  const microphone = () => props.snapshot.voice.microphone;
  const edit = createVoiceEdit(
    props,
    () => "voice.microphone",
    () => microphone()?.selectedId ?? null,
  );
  const options = createMemo(() => {
    const current = microphone();
    const choices = [
      { value: "", label: t("configPage.deviceTalk.systemDefault") },
      ...(current?.devices.map(({ id, name }) => ({ value: id, label: name })) ?? []),
    ];
    const selected = edit.value();
    if (selected && !current?.devices.some(({ id }) => id === selected)) {
      choices.push({
        value: selected,
        label: t("configPage.deviceTalk.disconnectedMicrophone", { id: selected }),
      });
    }
    return choices;
  });
  return (
    <>
      <SettingsSelectRow
        setting="device.voice.microphone"
        title={t("configPage.deviceTalk.microphone")}
        value={edit.value() ?? ""}
        options={options()}
        onChange={(value) => edit.submit(value || null)}
      />
      <VoiceWriteStatus saving={edit.saving()} />
    </>
  );
}

export function NativeVoiceControls(props: {
  capability: NativeDeviceSettingsCapability;
  snapshot: NativeDeviceSettingsSnapshot;
  presentationRetired: () => Promise<void>;
}) {
  const scope = createMemo(
    () => ({ capability: props.capability, retired: props.presentationRetired() }),
    {
      equals: (previous, next) =>
        previous.capability === next.capability && previous.retired === next.retired,
    },
  );
  return (
    <Show when={scope()} keyed>
      {(capturedScope) => {
        const isCurrent = () =>
          capturedScope.capability === props.capability &&
          capturedScope.retired === props.presentationRetired();
        return (
          <>
            <For each={voiceToggles} keyed={(key) => key}>
              {(key) => (
                <Show when={props.snapshot.voice[key()] !== undefined}>
                  <VoiceToggleRow
                    scope={capturedScope}
                    snapshot={props.snapshot}
                    isCurrent={isCurrent}
                    toggle={key()}
                  />
                </Show>
              )}
            </For>
            <Show when={props.snapshot.voice.talkStartChimeEnabled !== undefined}>
              <SettingsSection title={t("configPage.deviceTalk.statusChimes")}>
                <For each={chimeToggles} keyed={(key) => key}>
                  {(key) => (
                    <VoiceToggleRow
                      scope={capturedScope}
                      snapshot={props.snapshot}
                      isCurrent={isCurrent}
                      toggle={key()}
                    />
                  )}
                </For>
              </SettingsSection>
            </Show>
            <Show when={props.snapshot.voice.microphone}>
              <VoiceMicrophoneRow
                scope={capturedScope}
                snapshot={props.snapshot}
                isCurrent={isCurrent}
              />
            </Show>
          </>
        );
      }}
    </Show>
  );
}
