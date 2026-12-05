import type { JSX } from "@solidjs/web";
import { Show, createSignal, createUniqueId, lazy, onSettled } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { Kbd, KeyboardShortcut, ShortcutHint } from "../../../components/solid/kbd.tsx";
import { Menu, type MenuEntry, type MenuHandle } from "../../../components/solid/menu.tsx";
import { registerSessionNavigationEnglish } from "../../../i18n/locales/en-session-navigation.ts";
import { isMobileBrowserPlatform } from "../../../lib/browser-platform.ts";
import { canSubmitBeforeChatHistory } from "../../../lib/chat/commands.ts";
import {
  formatKeyboardShortcutParts,
  isApplePlatform,
  KEYBOARD_SHORTCUT_COMBOS,
} from "../../../lib/keyboard-shortcut-contract.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import type { MicrophonePickerProps } from "../composer-microphone-picker.ts";
import { ComposerContent } from "./chat-composer-content.tsx";
import type { createChatComposerContext } from "./chat-composer-frame.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { MicrophoneActivity, voiceStatusLabel } from "./chat-voice-activity.tsx";

registerEnglishCatalog(registerSessionNavigationEnglish);

const MicrophoneMenu = lazy(() => import("./chat-composer-microphone-menu.tsx"), {
  export: "MicrophoneMenu",
});

// The device affordance and microphone hint share one pointer-intent window.
const MICROPHONE_HOVER_DELAY_MS = 250;
const microphoneHoverStyle = {
  "--chat-microphone-reveal-delay": `${MICROPHONE_HOVER_DELAY_MS}ms`,
};

type ChatRunControlsProps = ReturnType<typeof createChatComposerContext>["runControlsProps"];

export function renderMicrophonePickerSolid(props: MicrophonePickerProps) {
  const menuId = createUniqueId();
  let handle: MenuHandle | undefined;
  let host!: HTMLDivElement;
  let pointerDeviceSelection = false;
  const label = () => t("chat.composer.microphoneInput");
  const [readItems, setReadItems] = createSignal<() => MenuEntry[]>();
  let focusOnReady = false;
  let focusLastOnReady = false;
  const items: MenuEntry[] = [
    {
      kind: "group",
      id: "microphone-menu-content",
      get items() {
        return readItems()?.() ?? [];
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
            onDevicePointer={(pointer) => {
              pointerDeviceSelection = pointer;
            }}
            onReady={(next) => {
              setReadItems(() => next);
              if (next && focusOnReady) {
                onSettled(() => {
                  const active = host.ownerDocument.activeElement;
                  if (
                    handle?.overlay.open &&
                    (active === handle.overlay.surface || host.contains(active))
                  ) {
                    if (focusLastOnReady) {
                      handle.itemElements().at(-1)?.focus({ preventScroll: true });
                    } else {
                      handle.focusFirst();
                    }
                  }
                });
              }
            }}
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
        focusOnReady = true;
        focusLastOnReady = event.key === "ArrowUp";
      }}
      onClick={(event) => {
        focusOnReady = event.detail === 0;
        focusLastOnReady = false;
      }}
    >
      <Menu
        id={`chat-microphone-${menuId}`}
        lazy
        panelClass="chat-talk-input-picker__menu"
        placement="top-end"
        pointerFocus="trigger"
        label={label()}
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
        onSelect={(item) => {
          if (item.id === "start-talk") {
            props.onStartTalk?.();
          } else if (item.id.startsWith("device:")) {
            const pointer = pointerDeviceSelection;
            pointerDeviceSelection = false;
            props.onSelect(item.id.slice("device:".length));
            // Pointer selection should not leave the hover-revealed microphone expanded.
            if (pointer) {
              queueMicrotask(() => handle?.overlay.trigger?.blur());
            }
          } else if (item.id === "capability:realtime") {
            props.onOpenTalkSettings?.();
          } else if (item.id === "capability:dictation") {
            props.onOpenDictationSettings?.();
          } else if (item.id === "speech-api-key") {
            props.onConfigureApiKey?.(undefined);
          } else if (item.id.startsWith("api-key:")) {
            props.onConfigureApiKey?.(item.id.slice("api-key:".length));
          }
        }}
      />
    </div>
  );
}

// New Session shares the microphone without run controls or a Talk session.
type ComposerVoiceButtonProps = {
  connected: boolean;
  disabled?: boolean;
  readDictation?: () => ComposerDictationOwner;
  microphonePicker?: JSX.Element;
  abortAction?: JSX.Element;
  /** Dictation-only surfaces must not promise Talk. */
  idleLabel?: string;
  onDirectDictationStart?: () => void;
};

export function renderComposerVoiceButtonSolid(props: ComposerVoiceButtonProps) {
  const active = () => props.readDictation?.()?.active === true;
  const finalizing = () => props.readDictation?.()?.finalizing === true;
  const holding = () => props.readDictation?.()?.locksComposer === true;
  const label = () =>
    active()
      ? t("chat.composer.dictationStopAndKeep")
      : (props.idleLabel ?? t("chat.composer.dictationCapability"));
  return (
    <span
      class={[
        "chat-talk-control",
        {
          "chat-talk-control--holding": holding() || Boolean(props.abortAction),
          "chat-talk-control--abort": Boolean(props.abortAction),
        },
      ]}
      style={microphoneHoverStyle}
    >
      <Show when={!props.abortAction} fallback={props.abortAction}>
        <openclaw-tooltip prop:content={label()} prop:delay={MICROPHONE_HOVER_DELAY_MS}>
          <button
            class={[
              "chat-send-btn",
              active() ? "chat-send-btn--dictating" : "chat-send-btn--voice",
            ]}
            type="button"
            onClick={(event: MouseEvent) => {
              event.preventDefault();
              if (active()) {
                if (!finalizing()) {
                  void props.readDictation?.()?.finishActive();
                }
              } else {
                props.onDirectDictationStart?.();
                props.readDictation?.()?.startDirect();
              }
            }}
            disabled={!active() && (!props.connected || props.disabled)}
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
      </Show>
      <ComposerContent>{props.microphonePicker}</ComposerContent>
    </span>
  );
}

export function ComposerDictationSendAction(props: {
  readDictation: () => ComposerDictationOwner;
  onSend: (submissionAction?: Event) => void;
}) {
  const finishAndSend = async (event: MouseEvent) => {
    const dictation = props.readDictation();
    const send = props.onSend;
    if (dictation.finalizing) {
      return;
    }
    await dictation.finishActive();
    // Keep the initiating input action when asynchronous dictation finishes.
    send(event);
  };
  return (
    <Show when={props.readDictation().active}>
      {props.readDictation().connecting ? null : (
        <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {props.readDictation().finalizing
            ? t("chat.composer.dictationFinalizing")
            : t("chat.composer.dictationListening")}
        </span>
      )}
      <openclaw-tooltip prop:content={t("chat.runControls.send")}>
        <button
          class="chat-send-btn chat-send-btn--send chat-send-btn--dictation-commit"
          type="button"
          onClick={(event: MouseEvent) => void finishAndSend(event)}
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
  props: Pick<ChatRunControlsProps, "canAbort" | "onAbort"> & {
    inMicrophoneSlot?: boolean;
  },
) {
  const label = () =>
    t(props.inMicrophoneSlot ? "chat.runControls.stopGenerating" : "chat.runControls.stop");
  return (
    <>
      {props.canAbort ? (
        <openclaw-tooltip>
          <span slot="content">
            <ShortcutHint label={label()} combo={KEYBOARD_SHORTCUT_COMBOS.escape} />
          </span>
          <button
            class="chat-send-btn chat-send-btn--stop"
            onClick={() => props.onAbort?.()}
            disabled={!props.onAbort}
            aria-label={label()}
          >
            <Icon name="stop" />
            <span class="agent-chat__control-label">{label()}</span>
          </button>
        </openclaw-tooltip>
      ) : null}
    </>
  );
}

export function renderChatPrimaryActionsSolid(props: ChatRunControlsProps) {
  const MicrophonePicker = renderMicrophonePickerSolid;
  const hasComposedContent = () => Boolean(props.draft.trim() || props.hasAttachments);
  const labels = () =>
    props.suggestionComposer
      ? (["chat.sessionSuggestions.suggest", "chat.sessionSuggestions.suggestMessage"] as const)
      : !props.canAbort || props.followUpMode === undefined || props.followUpMode === "interrupt"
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
  const sendDisabledReason = () =>
    props.canSend && canSubmitBeforeChatHistory(props.draft) ? null : props.submitDisabledReason;
  const sendBusy = () => props.sending || Boolean(sendDisabledReason() && props.submitPending);
  const sendStatus = () =>
    sendDisabledReason() ??
    (props.sending
      ? t("chat.composer.sendingMessage")
      : hasComposedContent()
        ? null
        : t("chat.composer.emptyHint"));
  const hasSendableContent = () =>
    hasComposedContent() && props.canSend && !props.sending && !sendDisabledReason();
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
        class={["chat-send-btn chat-send-btn--send", { "chat-send-btn--sending": props.sending }]}
        onClick={(event) => props.onSend(event)}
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
  const talkLabel = () =>
    t(props.voiceActive ? "chat.composer.stopVoiceInput" : "chat.composer.realtimeTalkCapability");
  const canStartTalk = () =>
    props.talkReady &&
    props.connected &&
    !props.sending &&
    !props.submitDisabledReason &&
    !props.readDictation?.()?.locksComposer;
  const showIdleTalk = () =>
    props.onToggleVoice &&
    canStartTalk() &&
    !props.isBusy &&
    !props.canAbort &&
    !props.submissionLabel &&
    !props.preparingAttachments &&
    !props.draft &&
    !props.hasAttachments;
  const microphonePicker = (
    <Show when={props.microphonePicker}>
      {(picker) => (
        <MicrophonePicker
          {...picker()}
          onStartTalk={
            props.canAbort && !props.voiceActive && canStartTalk() ? props.onToggleVoice : undefined
          }
        />
      )}
    </Show>
  );
  const AbortAction = renderChatAbortActionSolid;
  const abortInMicSlot = () =>
    props.mobileComposer &&
    props.canAbort &&
    !props.voiceActive &&
    !hasComposedContent() &&
    !props.readDictation?.()?.active;
  const VoiceButton = renderComposerVoiceButtonSolid;
  const TalkAction = () => (
    <openclaw-tooltip prop:content={talkLabel()}>
      <button
        class={[
          "chat-send-btn",
          props.voiceActive ? "chat-send-btn--voice-live" : "chat-send-btn--talk-idle",
          { "chat-send-btn--voice-error": voiceErrored() },
        ]}
        type="button"
        onClick={() => props.onToggleVoice?.()}
        aria-label={talkLabel()}
        aria-pressed={props.voiceActive ? "true" : "false"}
      >
        {props.voiceActive ? (
          <>
            <Show when={!voiceErrored()}>
              <MicrophoneActivity status={props.voiceStatus} inputLevel={props.voiceInputLevel} />
            </Show>
            <span class="chat-send-btn__voice-stop-glyph">
              <Icon name="stop" />
            </span>
          </>
        ) : (
          <Icon name="audioLines" />
        )}
      </button>
    </openclaw-tooltip>
  );
  const PrimaryAction = () => (
    <>
      {props.readDictation?.()?.active ? (
        !props.submitDisabledReason || canSubmitBeforeChatHistory(props.draft) ? (
          <ComposerDictationSendAction readDictation={props.readDictation} onSend={props.onSend} />
        ) : (
          <SendAction />
        )
      ) : props.canAbort && !hasSendableContent() ? (
        abortInMicSlot() ? null : (
          <AbortAction {...props} />
        )
      ) : showIdleTalk() ? (
        <TalkAction />
      ) : (
        <SendAction />
      )}
    </>
  );
  return (
    <>
      <Show when={props.readDictation || props.microphonePicker || abortInMicSlot()}>
        <VoiceButton
          abortAction={abortInMicSlot() ? <AbortAction {...props} inMicrophoneSlot /> : undefined}
          connected={props.connected}
          readDictation={props.readDictation}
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
      <span class="chat-desktop-primary-action">
        {props.voiceActive ? <AbortAction {...props} /> : <PrimaryAction />}
      </span>
    </>
  );
}
