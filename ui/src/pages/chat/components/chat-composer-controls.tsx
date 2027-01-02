import type { JSX } from "@solidjs/web";
import { createMemo, Show, createSignal, createUniqueId, lazy } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { Kbd, KeyboardShortcut, ShortcutHint } from "../../../components/solid/kbd.tsx";
import { Menu, type MenuEntry, type MenuHandle } from "../../../components/solid/menu.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerSessionNavigationEnglish } from "../../../i18n/locales/en-session-navigation.ts";
import { isMobileBrowserPlatform } from "../../../lib/browser-platform.ts";
import type { RecordingSendTarget } from "../../../lib/chat/chat-types.ts";
import { canSubmitBeforeChatHistory } from "../../../lib/chat/commands.ts";
import {
  formatKeyboardShortcutParts,
  isApplePlatform,
  KEYBOARD_SHORTCUT_COMBOS,
} from "../../../lib/keyboard-shortcut-contract.ts";
import { projectApplicationConfig } from "../../../lib/reactive/application.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import type { MicrophonePickerProps } from "../composer-microphone-picker.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";
import type { MicrophoneMenuActions } from "./chat-composer-microphone-menu.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { MicrophoneActivity, voiceStatusLabel } from "./chat-voice-activity.tsx";

registerEnglishCatalog(registerSessionNavigationEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

const MicrophoneMenu = lazy(() => import("./chat-composer-microphone-menu.tsx"), {
  export: "MicrophoneMenu",
});

const MICROPHONE_HOVER_DELAY_MS = 250;
const STOP_AFTER_SEND_GUARD_MS = 700;
const STOP_TO_TALK_GUARD_MS = 1_000;
const STOP_TO_TALK_ARM_MS = 30_000;
const microphoneHoverStyle = {
  "--chat-microphone-reveal-delay": `${MICROPHONE_HOVER_DELAY_MS}ms`,
};

type ChatRunControlsProps = ReturnType<typeof createChatComposerContext>["runControlsProps"];

export function renderMicrophonePickerSolid(props: MicrophonePickerProps) {
  const menuId = createUniqueId();
  let handle: MenuHandle | undefined;
  let host!: HTMLDivElement;
  const [actions, setActions] = createSignal<MicrophoneMenuActions>();
  let openingFocus: "first" | "last" | undefined;
  const items: MenuEntry[] = [
    {
      kind: "group",
      id: "microphone-menu-content",
      get items() {
        return actions()?.items() ?? [];
      },
      render: (renderItems) => (
        <ChatLazyBoundary
          fallback={renderItems(() => [
            { id: "microphone-menu-loading", label: t("common.loading"), disabled: true },
          ])}
        >
          <MicrophoneMenu
            picker={props}
            renderItems={renderItems}
            readTrigger={() => ({ host, handle, openingFocus })}
            onReady={setActions}
          />
        </ChatLazyBoundary>
      ),
    },
  ];
  return (
    <div
      ref={(element) => {
        host = element;
      }}
      class="chat-talk-input-picker"
      onKeyDown={(event) => {
        openingFocus = event.key === "ArrowUp" ? "last" : "first";
      }}
      onClick={(event) => {
        openingFocus = event.detail === 0 ? "first" : undefined;
      }}
    >
      <Menu
        id={`chat-microphone-${menuId}`}
        lazy
        panelClass="chat-talk-input-picker__menu"
        placement="top-end"
        pointerFocus="trigger"
        label={t("chat.composer.microphoneInput")}
        open={props.open}
        triggerClass="chat-talk-input-picker__trigger"
        trigger={<Icon name="chevronDown" />}
        items={items}
        ref={(next) => {
          handle = next;
        }}
        onOpenChange={(open) => {
          host.toggleAttribute("open", open);
          if (open) {
            props.onOpen();
          } else {
            props.onClose();
          }
        }}
        onSelect={(item) => actions()?.select(item.id)}
      />
    </div>
  );
}

export type ComposerRecordingProps = {
  recordingControls?: ChatAttachmentControlsProps;
  recording?: { supported: boolean; revision: string };
};

type ComposerVoiceButtonProps = ComposerRecordingProps & {
  connected: boolean;
  disabled?: boolean;
  readDictation?: () => ComposerDictationOwner;
  microphonePicker?: JSX.Element;
  idleLabel?: string;
  onDirectDictationStart?: () => void;
};

export function renderComposerVoiceButtonSolid(props: ComposerVoiceButtonProps) {
  const active = () => props.readDictation?.()?.active === true;
  const finalizing = () => props.readDictation?.()?.finalizing === true;
  const holding = () => props.readDictation?.()?.locksComposer === true;
  const config = createMemo(() => {
    const source = props.recordingControls?.uploadConfig;
    return source && projectApplicationConfig(source);
  });
  const record = createMemo(() => {
    const controls = props.recordingControls;
    const settings = config()?.read();
    return controls &&
      !controls.imagesOnly &&
      !controls.suggestionComposer &&
      settings?.audioRecordingsEnabled &&
      settings.uploadsEnabled &&
      props.recording?.supported &&
      props.recording.revision
      ? { controls, revision: props.recording.revision }
      : undefined;
  });
  const label = () =>
    active()
      ? t(
          props.readDictation?.()?.recordingAudio
            ? "chat.composer.stopRecording"
            : "chat.composer.dictationStopAndKeep",
        )
      : record()
        ? t("chat.composer.recordAudio")
        : (props.idleLabel ?? t("chat.composer.dictationCapability"));
  return (
    <span
      class={[
        "chat-talk-control",
        {
          "chat-talk-control--holding": holding(),
        },
      ]}
      style={microphoneHoverStyle}
    >
      <openclaw-tooltip prop:content={label()} prop:delay={MICROPHONE_HOVER_DELAY_MS}>
        <button
          class={["chat-send-btn", active() ? "chat-send-btn--dictating" : "chat-send-btn--voice"]}
          type="button"
          onClick={(event: MouseEvent) => {
            event.preventDefault();
            if (active()) {
              if (!finalizing()) {
                void props.readDictation?.()?.finishActive();
              }
            } else {
              props.onDirectDictationStart?.();
              props.readDictation?.()?.startDirect(record());
            }
          }}
          disabled={
            !active() &&
            (!props.connected ||
              props.disabled ||
              record()?.controls.disabled ||
              record()?.controls.cameraActive === false)
          }
          aria-disabled={finalizing() ? "true" : "false"}
          aria-label={label()}
        >
          {active() ? (
            <Icon name="stop" />
          ) : (
            <>
              <Icon name="mic" />
              <span class="agent-chat__control-label">{label()}</span>
            </>
          )}
        </button>
      </openclaw-tooltip>
      {props.microphonePicker}
    </span>
  );
}

export function ComposerDictationSendAction(props: {
  readDictation: () => ComposerDictationOwner;
  captureRecordingSend?: ChatAttachmentControlsProps["captureRecordingSend"];
  onSend: (submissionAction?: Event, recordingSend?: RecordingSendTarget) => void;
}) {
  const finishAndSend = async (event: MouseEvent) => {
    const dictation = props.readDictation();
    const send = props.onSend;
    if (dictation.finalizing || (dictation.connecting && dictation.recordingAudio)) {
      return;
    }
    const target = dictation.recordingAudio ? props.captureRecordingSend?.() : undefined;
    if (await dictation.finishForSend()) {
      send(event, target);
    }
  };
  return (
    <Show when={props.readDictation().active}>
      <openclaw-tooltip prop:content={t("chat.runControls.send")}>
        <button
          class="chat-send-btn chat-send-btn--send chat-send-btn--dictation-commit"
          type="button"
          onClick={(event: MouseEvent) => void finishAndSend(event)}
          disabled={
            props.readDictation().recordingAudio &&
            (props.readDictation().connecting || props.readDictation().finalizing)
          }
          aria-disabled={props.readDictation().finalizing ? "true" : "false"}
          aria-label={t("chat.runControls.send")}
        >
          <Icon name="arrowUp" />
        </button>
      </openclaw-tooltip>
    </Show>
  );
}

export function renderChatAbortActionSolid(
  props: Pick<ChatRunControlsProps, "canStop" | "onAbort" | "stopping"> & {
    shouldIgnoreClick?: (event: MouseEvent) => boolean;
    onStopClick?: (event: MouseEvent) => void;
  },
) {
  const label = () => t(props.stopping ? "chat.subagentsPanel.stopping" : "chat.runControls.stop");
  return (
    <>
      {props.canStop ? (
        <openclaw-tooltip>
          <span slot="content">
            <ShortcutHint label={label()} combo={KEYBOARD_SHORTCUT_COMBOS.escape} />
          </span>
          <button
            class="chat-send-btn chat-send-btn--stop"
            onClick={(event: MouseEvent) => {
              if (!props.shouldIgnoreClick?.(event)) {
                props.onStopClick?.(event);
                props.onAbort?.();
              }
            }}
            disabled={!props.onAbort || props.stopping}
            aria-busy={props.stopping ? "true" : undefined}
            aria-label={label()}
          >
            {props.stopping ? (
              <span class="btn__spinner" aria-hidden="true" />
            ) : (
              <Icon name="stop" />
            )}
            <span class="agent-chat__control-label">{label()}</span>
          </button>
        </openclaw-tooltip>
      ) : null}
    </>
  );
}

export function microphonePickerWithTalk(props: ChatRunControlsProps) {
  if (!props.microphonePicker) {
    return undefined;
  }
  return {
    ...props.microphonePicker,
    onStartTalk:
      props.canAbort && !props.voiceActive && canStartTalk(props) ? props.onToggleVoice : undefined,
  };
}

function canStartTalk(props: ChatRunControlsProps) {
  return (
    props.talkReady &&
    props.connected &&
    !props.sending &&
    !props.submitDisabledReason &&
    !props.readDictation?.()?.locksComposer
  );
}

export function ComposerTalkStartButton(props: { onStart: () => void; disabled?: boolean }) {
  const label = () => t("chat.composer.realtimeTalkCapability");
  return (
    <openclaw-tooltip prop:content={label()}>
      <button
        class="chat-send-btn chat-send-btn--talk-idle"
        type="button"
        disabled={props.disabled}
        onClick={() => props.onStart()}
        aria-label={label()}
        aria-pressed="false"
      >
        <Icon name="audioLines" />
      </button>
    </openclaw-tooltip>
  );
}

export function renderChatPrimaryActionsSolid(
  props: ChatRunControlsProps & ComposerRecordingProps,
) {
  const MicrophonePicker = renderMicrophonePickerSolid;
  const hasComposedContent = () =>
    Boolean(props.draft.trim() || props.hasAttachments || props.preparingAttachments);
  const sending = () =>
    props.sending &&
    (Boolean(props.suggestionComposer) || props.recalling || !hasComposedContent());
  const labels = () =>
    props.suggestionComposer
      ? (["chat.sessionSuggestions.suggest", "chat.sessionSuggestions.suggestMessage"] as const)
      : !props.turnOpen || props.followUpMode === undefined || props.followUpMode === "interrupt"
        ? (["chat.runControls.send", "chat.runControls.sendMessage"] as const)
        : props.followUpMode === "steer"
          ? (["chat.queue.steer", "chat.followUpModeSteer"] as const)
          : (["chat.runControls.queue", "chat.runControls.queueMessage"] as const);
  const label = () => props.submissionLabel ?? t(labels()[0]);
  const description = () => props.submissionLabel ?? t(labels()[1]);
  const alternateLabel = () =>
    t(props.alternateFollowUpMode === "queue" ? "chat.runControls.queue" : "chat.queue.steer");
  const alternateAvailable = () =>
    props.alternateFollowUpMode && props.canSend && hasComposedContent();
  const voiceErrored = () => props.voiceStatus === "error";
  const cameraLabel = () =>
    t(props.voiceVideoEnabled ? "chat.composer.turnCameraOff" : "chat.composer.turnCameraOn");
  let pointerSentAt = -Infinity;
  const noteSendClick = (event: MouseEvent) => {
    pointerSentAt = event.detail > 0 ? performance.now() : -Infinity;
  };
  const ignoreStopAfterPointerSend = (event: MouseEvent) =>
    event.detail > 0 && performance.now() - pointerSentAt < STOP_AFTER_SEND_GUARD_MS;

  const sendDisabledReason = () =>
    props.canSend && canSubmitBeforeChatHistory(props.draft) ? null : props.submitDisabledReason;
  const sendBusy = () => sending() || Boolean(sendDisabledReason() && props.submitPending);
  const sendStatus = () =>
    sendDisabledReason() ??
    (sending()
      ? t("chat.composer.sendingMessage")
      : hasComposedContent()
        ? null
        : t("chat.composer.emptyHint"));
  const hasSendableContent = () =>
    hasComposedContent() &&
    props.canSend &&
    !props.recalling &&
    !sending() &&
    !sendDisabledReason();
  const showShortcutTooltip = () =>
    !isMobileBrowserPlatform() && !props.preparingAttachments && sendStatus() == null;
  const SendAction = () => (
    <openclaw-tooltip
      prop:content={
        props.preparingAttachments
          ? (props.videoPreparationStatus?.message ?? t("chat.composer.preparingAttachments"))
          : showShortcutTooltip()
            ? ""
            : (sendStatus() ?? label())
      }
    >
      <Show when={showShortcutTooltip()}>
        <span slot="content">
          {label()}{" "}
          <KeyboardShortcut
            combo={
              props.sendShortcut === "modifier-enter"
                ? KEYBOARD_SHORTCUT_COMBOS.modifiedEnter
                : KEYBOARD_SHORTCUT_COMBOS.sendMessage
            }
            inline
          />
          <Show when={alternateAvailable()}>
            {" · "}
            {alternateLabel()}{" "}
            <Kbd
              keys={
                isApplePlatform()
                  ? t("chat.sendShortcutModifierEnter")
                  : formatKeyboardShortcutParts(KEYBOARD_SHORTCUT_COMBOS.modifiedEnter, false)
              }
              inline
            />
          </Show>
        </span>
      </Show>
      <button
        class={["chat-send-btn chat-send-btn--send", { "chat-send-btn--sending": sending() }]}
        onClick={(event) => {
          noteSendClick(event);
          props.onSend(event);
        }}
        disabled={!hasSendableContent()}
        aria-label={sendStatus() ?? description()}
        aria-busy={
          sendBusy() || (props.videoPreparationStatus?.busy ?? props.preparingAttachments)
            ? "true"
            : "false"
        }
      >
        {sendBusy() ? <span class="btn__spinner" aria-hidden="true" /> : <Icon name="arrowUp" />}
        <span class="agent-chat__control-label">{label()}</span>
      </button>
    </openclaw-tooltip>
  );
  const talkLabel = () => t("chat.composer.stopVoiceInput");
  const showIdleTalk = () =>
    props.onToggleVoice &&
    canStartTalk(props) &&
    !props.isBusy &&
    !props.canStop &&
    !props.submissionLabel &&
    !props.preparingAttachments &&
    !props.draft &&
    !props.hasAttachments;
  const [talkGuardArmed, setTalkGuardArmed] = createSignal(false);
  let talkGuardDeadline = 0;
  createTimeout(
    () => {
      talkGuardDeadline = 0;
      setTalkGuardArmed(false);
    },
    () => {
      if (!talkGuardArmed()) {
        return undefined;
      }
      if (talkGuardDeadline === 0 && !props.canStop && (props.draft || props.hasAttachments)) {
        return 0;
      }
      if (showIdleTalk() && talkGuardDeadline === 0) {
        talkGuardDeadline = Date.now() + STOP_TO_TALK_GUARD_MS;
      }
      return talkGuardDeadline === 0
        ? STOP_TO_TALK_ARM_MS
        : Math.max(0, talkGuardDeadline - Date.now());
    },
  );
  const armStopToTalkGuard = (event: MouseEvent) => {
    if (event.detail === 0) {
      return;
    }
    talkGuardDeadline = 0;
    setTalkGuardArmed(true);
  };
  const talkGuarded = () => talkGuardArmed();
  const microphonePicker = (
    <Show when={!props.mobileComposer && microphonePickerWithTalk(props)}>
      {(picker) => <MicrophonePicker {...picker()} />}
    </Show>
  );
  const AbortAction = renderChatAbortActionSolid;
  const VoiceButton = renderComposerVoiceButtonSolid;
  const TalkAction = () => (
    <openclaw-tooltip prop:content={talkLabel()}>
      <button
        class={[
          "chat-send-btn chat-send-btn--voice-live",
          { "chat-send-btn--voice-error": voiceErrored() },
        ]}
        type="button"
        onClick={() => props.onToggleVoice?.()}
        aria-label={talkLabel()}
        aria-pressed="true"
      >
        <Show when={!voiceErrored()}>
          <MicrophoneActivity status={props.voiceStatus} inputLevel={props.voiceInputLevel} />
        </Show>
        <span class="chat-send-btn__voice-stop-glyph">
          <Icon name="stop" />
        </span>
      </button>
    </openclaw-tooltip>
  );
  const PrimaryAction = () => (
    <>
      {props.voiceActive ? (
        <AbortAction {...props} onStopClick={armStopToTalkGuard} />
      ) : props.readDictation?.()?.active ? (
        !props.submitDisabledReason || canSubmitBeforeChatHistory(props.draft) ? (
          <ComposerDictationSendAction
            readDictation={props.readDictation}
            captureRecordingSend={props.recordingControls?.captureRecordingSend}
            onSend={props.onSend}
          />
        ) : (
          <SendAction />
        )
      ) : props.canStop && !hasComposedContent() ? (
        <AbortAction
          {...props}
          shouldIgnoreClick={ignoreStopAfterPointerSend}
          onStopClick={armStopToTalkGuard}
        />
      ) : showIdleTalk() ? (
        <ComposerTalkStartButton disabled={talkGuarded()} onStart={() => props.onToggleVoice?.()} />
      ) : (
        <SendAction />
      )}
    </>
  );
  return (
    <>
      <Show when={props.readDictation || props.microphonePicker}>
        <VoiceButton
          connected={props.connected}
          readDictation={props.readDictation}
          recordingControls={props.recordingControls}
          recording={props.recording}
          onDirectDictationStart={props.onDirectDictationStart}
          microphonePicker={microphonePicker}
          disabled={props.voiceActive || !props.readDictation}
        />
      </Show>
      <Show when={props.onToggleVoice && props.voiceActive}>
        <TalkAction />
      </Show>
      <Show when={props.voiceActive && !voiceErrored() && props.voiceStatus !== "connecting"}>
        <span
          class="sr-only agent-chat__voice-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {voiceStatusLabel(props.voiceStatus, props.voiceDetail)}
        </span>
      </Show>
      <Show when={props.voiceActive && props.voiceVideoCapable && props.onToggleCamera}>
        <openclaw-tooltip prop:content={cameraLabel()}>
          <button
            class="chat-send-btn chat-send-btn--voice"
            type="button"
            onClick={() => props.onToggleCamera?.()}
            disabled={
              props.voiceVideoPending || props.voiceStatus === "connecting" || voiceErrored()
            }
            aria-label={cameraLabel()}
            aria-pressed={props.voiceVideoEnabled ? "true" : "false"}
          >
            <Icon name={props.voiceVideoEnabled ? "cameraOff" : "camera"} />
            <span class="agent-chat__control-label">{cameraLabel()}</span>
          </button>
        </openclaw-tooltip>
      </Show>
      <Show
        when={
          props.canStop &&
          hasComposedContent() &&
          (props.waitingForState || !hasSendableContent()) &&
          !props.voiceActive &&
          !props.readDictation?.()?.active
        }
      >
        <AbortAction {...props} />
      </Show>
      <span class="chat-mobile-primary-action chat-desktop-primary-action">
        <PrimaryAction />
      </span>
    </>
  );
}
