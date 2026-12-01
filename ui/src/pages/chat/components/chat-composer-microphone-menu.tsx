import type { JSX } from "@solidjs/web";
import { createMemo, onSettled } from "solid-js";
import { patchSettings } from "../../../app/settings.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { InlineAlert } from "../../../components/solid/inline-alert.tsx";
import { MenuHeading } from "../../../components/solid/menu-heading.tsx";
import type { MenuEntry } from "../../../components/solid/menu.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import type { MicrophonePickerProps } from "../composer-microphone-picker.ts";
import { type RealtimeTalkDeviceIssue, realtimeTalkDeviceIssueMessage } from "../talk/input.ts";
import { voiceApiKeyMessage } from "../voice-api-key-notice.tsx";

export type MicrophoneMenuContent = { items: () => MenuEntry[]; select: (id: string) => void };

export function MicrophoneMenu(props: {
  picker: MicrophonePickerProps;
  renderItems: (items: () => readonly MenuEntry[]) => JSX.Element;
  onReady: (menu: MicrophoneMenuContent | undefined) => void;
  onDevicePointerSelect: () => void;
}) {
  let pointerDeviceSelection = false;
  const items = createMemo(
    () => {
      const keyed = props.picker.apiKeyProviders ?? {};
      const splitMissing = props.picker.splitTalkMissing;
      const talkUnavailableReason =
        splitMissing === "both"
          ? t("chat.composer.splitTalkProvidersUnavailable")
          : splitMissing === "speech"
            ? t("chat.composer.splitTalkSpeechUnavailable")
            : splitMissing === "transcription"
              ? t("chat.composer.dictationProviderUnavailableShort")
              : t("chat.composer.realtimeTalkProviderUnavailable");
      const capabilityRow = (
        key: "realtime" | "dictation",
        status: MicrophonePickerProps["realtimeStatus"],
        provider: string | undefined,
        fallback: {
          label: string;
          unavailableReason: string;
          canConfigure: boolean;
        },
      ) =>
        // A sign-in without voice names its fix: that provider's API key.
        provider && props.picker.onConfigureApiKey && status === "unavailable"
          ? {
              key,
              status,
              label: voiceApiKeyMessage(key === "realtime" ? "talk" : "dictation", provider),
              unavailableReason: undefined,
              canConfigure: true,
              provider,
            }
          : { key, status, ...fallback, provider: undefined };
      let capabilities = [
        capabilityRow(
          "realtime",
          props.picker.realtimeStatus,
          splitMissing === "both" ? undefined : (keyed.talk ?? keyed.speech),
          {
            label: t("chat.composer.realtimeTalkCapability"),
            unavailableReason: talkUnavailableReason,
            canConfigure: Boolean(props.picker.onOpenTalkSettings),
          },
        ),
        capabilityRow("dictation", props.picker.dictationStatus, keyed.dictation, {
          label: t("chat.composer.dictationCapability"),
          unavailableReason: t("chat.composer.dictationProviderUnavailableShort"),
          canConfigure: Boolean(props.picker.onOpenDictationSettings),
        }),
      ].filter(
        (capability) =>
          capability.status !== "ready" &&
          (capability.key !== "realtime" || props.picker.showRealtimeCapability !== false),
      );
      // Talk and dictation missing the same key read as one fix, not two.
      if (
        capabilities.length === 2 &&
        !keyed.speech &&
        capabilities[0]!.provider &&
        capabilities[0]!.provider === capabilities[1]!.provider
      ) {
        capabilities = [
          {
            ...capabilities[1]!,
            label: voiceApiKeyMessage("voice", capabilities[1]!.provider),
          },
        ];
      }
      const entries: MenuEntry[] = [
        {
          kind: "content",
          id: "heading",
          content: <MenuHeading label={t("chat.composer.microphoneInput")} />,
        },
      ];
      const notice = (id: string, className: string, message: string, role?: "status" | "alert") =>
        entries.push({
          id,
          label: message,
          disabled: true,
          class: "chat-talk-input-picker__notice",
          content: (
            <div class={className} role={role}>
              {message}
            </div>
          ),
        });
      const fault = (id: string, issue: RealtimeTalkDeviceIssue) => {
        const message = realtimeTalkDeviceIssueMessage(issue, "audioinput");
        entries.push({
          id,
          label: message,
          disabled: true,
          class: "chat-talk-input-picker__notice",
          content: (
            <InlineAlert compact tone="warning" class="chat-talk-input-picker__alert">
              {message}
            </InlineAlert>
          ),
        });
      };
      if (props.picker.mode) {
        entries.unshift(
          {
            kind: "content",
            id: "mode-heading",
            content: <MenuHeading label={t("chat.composer.microphoneMode")} />,
          },
          ...(
            [
              ["dictate", "chat.composer.dictateText"],
              ["clip", "chat.composer.recordVoiceClip"],
              ["talk", "chat.composer.realtimeVoice"],
            ] as const
          ).map(([mode, key]): MenuEntry => ({
            id: `mode:${mode}`,
            label: t(key),
            type: "radio",
            checked: props.picker.mode === mode,
            disabled: props.picker.recording,
          })),
          {
            kind: "content",
            id: "gesture-heading",
            content: <MenuHeading label={t("chat.composer.microphoneGesture")} />,
          },
          ...(
            [
              ["toggle", "chat.composer.microphoneToggle"],
              ["hold", "chat.composer.microphoneHold"],
            ] as const
          ).map(([gesture, key]): MenuEntry => ({
            id: `gesture:${gesture}`,
            label: t(key),
            type: "radio",
            checked: (gesture === "hold") === props.picker.holdToRecord,
            disabled: props.picker.recording || props.picker.mode === "talk",
          })),
        );
      }
      const issue =
        !props.picker.loading && props.picker.devices.length === 0 ? props.picker.issue : null;
      if (issue) {
        if (issue === "none-found" || issue === "list-unsupported") {
          notice(
            "unavailable",
            "chat-talk-input-picker__empty",
            realtimeTalkDeviceIssueMessage(issue, "audioinput"),
            "status",
          );
        } else {
          fault("unavailable", issue);
        }
      } else {
        for (const option of [
          { deviceId: "", label: t("chat.composer.systemDefaultMicrophone") },
          ...(props.picker.loading ? [] : props.picker.devices),
        ]) {
          entries.push({
            id: `device:${option.deviceId}`,
            label: option.label,
            type: "radio",
            checked: option.deviceId === props.picker.selectedDeviceId,
            class: "chat-talk-input-picker__item",
            attributes: {
              "data-chat-talk-device": "",
              value: option.deviceId,
              onClick: (event) => {
                pointerDeviceSelection = event.detail > 0;
              },
            },
            icon: (
              <span class="chat-talk-input-picker__option-icon" aria-hidden="true">
                <Icon name="mic" />
              </span>
            ),
            content: <span class="chat-talk-input-picker__label">{option.label}</span>,
            details: (
              <span class="chat-talk-input-picker__check" aria-hidden="true">
                {option.deviceId === props.picker.selectedDeviceId ? <Icon name="check" /> : null}
              </span>
            ),
          });
        }
        if (props.picker.loading) {
          notice("loading", "chat-talk-input-picker__note", t("common.loading"), "status");
        }
        if (props.picker.issue) {
          fault("issue", props.picker.issue);
        }
        if (props.picker.voiceActive) {
          notice(
            "active-hint",
            "chat-talk-input-picker__hint",
            t("chat.composer.microphoneAppliesNextSession"),
          );
        }
      }
      // Sections meet at a divider; rows inside a section never draw their own.
      const separator = (id: string) =>
        entries.push({ kind: "content", id, content: <div role="separator" /> });
      if (capabilities.length > 0 || props.picker.onStartTalk) {
        separator("capabilities-separator");
      }
      if (props.picker.onStartTalk) {
        entries.push({
          id: "start-talk",
          label: t("chat.composer.realtimeTalkCapability"),
          icon: <Icon name="audioLines" />,
        });
      }
      for (const capability of capabilities) {
        const detail =
          capability.status === "checking"
            ? t("chat.composer.talkCapabilityChecking")
            : capability.status === "unknown"
              ? t("chat.composer.talkCapabilityUnknown")
              : capability.unavailableReason;
        entries.push({
          id: capability.provider
            ? capability.key === "realtime" && keyed.speech
              ? "speech-api-key"
              : `api-key:${capability.provider}`
            : `capability:${capability.key}`,
          label: [
            capability.label,
            detail,
            capability.canConfigure ? t("chat.composer.configureCapability") : null,
          ]
            .filter(Boolean)
            .join(" "),
          disabled: !capability.canConfigure,
          class: "chat-talk-input-picker__capability",
          attributes: {
            "data-chat-talk-capability": capability.key,
            "data-status": capability.status,
          },
          closeOnSelect: false,
          content: (
            <span class="chat-talk-input-picker__capability-copy" role="status">
              <strong>
                {capability.status === "unavailable" ? (
                  <span class="chat-talk-input-picker__capability-alert" aria-hidden="true">
                    <Icon name="alertTriangle" />
                  </span>
                ) : null}
                <span>{capability.label}</span>
              </strong>
              {detail && <span>{detail}</span>}
            </span>
          ),
          details: capability.canConfigure ? (
            <span class="chat-talk-input-picker__settings">
              <span aria-hidden="true">
                <Icon name="settings" />
              </span>
              <span>{t("chat.composer.configureCapability")}</span>
            </span>
          ) : undefined,
        });
      }
      if (props.picker.onOpenTalkSettings && props.picker.mode) {
        separator("voice-settings-separator");
        entries.push({ id: "voice-settings", label: t("chat.composer.voiceAndTalkSettings") });
      }
      return entries;
    },
    { lazy: true },
  );
  const select = (id: string) => {
    if (id === "start-talk") {
      props.picker.onStartTalk?.();
    } else if (id.startsWith("device:")) {
      props.picker.onSelect(id.slice("device:".length));
      // Pointer selection should not leave the hover-revealed microphone expanded.
      if (pointerDeviceSelection) {
        pointerDeviceSelection = false;
        props.onDevicePointerSelect();
      }
    } else if (id === "mode:dictate" || id === "mode:clip" || id === "mode:talk") {
      patchSettings({
        composerMicrophoneMode:
          id === "mode:dictate" ? "dictate" : id === "mode:clip" ? "clip" : "talk",
      });
    } else if (id === "gesture:hold" || id === "gesture:toggle") {
      patchSettings({ composerMicrophoneGesture: id === "gesture:hold" ? "hold" : "toggle" });
    } else if (id === "voice-settings" || id === "capability:realtime") {
      props.picker.onOpenTalkSettings?.();
    } else if (id === "capability:dictation") {
      props.picker.onOpenDictationSettings?.();
    } else if (id === "speech-api-key") {
      props.picker.onConfigureApiKey?.(undefined);
    } else if (id.startsWith("api-key:")) {
      props.picker.onConfigureApiKey?.(id.slice("api-key:".length));
    }
  };
  onSettled(() => {
    props.onReady({ items, select });
    return () => props.onReady(undefined);
  });
  return <>{props.renderItems(items)}</>;
}
