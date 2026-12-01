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
import { nativeListener } from "../../../lib/solid-native-listener.ts";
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
          if (item.id.startsWith("device:")) {
            const pointer = pointerDeviceSelection;
            pointerDeviceSelection = false;
            props.onSelect(item.id.slice("device:".length));
            // Pointer selection should not leave the hover-revealed microphone expanded.
            if (pointer) {
              queueMicrotask(() => handle?.overlay.trigger?.blur());
            }
          } else if (
            item.id === "mode:dictate" ||
            item.id === "mode:clip" ||
            item.id === "mode:talk"
          ) {
            props.onModeChange?.(
              item.id === "mode:dictate" ? "dictate" : item.id === "mode:clip" ? "clip" : "talk",
            );
          } else if (item.id === "gesture:hold" || item.id === "gesture:toggle") {
            props.onGestureChange?.(item.id === "gesture:hold" ? "hold" : "toggle");
          } else if (item.id === "voice-settings" || item.id === "capability:realtime") {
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
  /** Dictation-only surfaces must not promise Talk. */
  idleLabel?: string;
  stopLabel?: string;
  onDirectDictationStart?: () => void;
  holdToRecord?: boolean;
  showCancel?: boolean;
  alternate?: JSX.Element;
};

export function renderComposerVoiceButtonSolid(props: ComposerVoiceButtonProps) {
  const active = () => props.readDictation?.()?.active === true;
  const finalizing = () => props.readDictation?.()?.finalizing === true;
  const holding = () => props.readDictation?.()?.locksComposer === true;
  const label = () =>
    active()
      ? (props.stopLabel ?? t("chat.composer.dictationStopAndKeep"))
      : (props.idleLabel ?? t("chat.composer.dictationCapability"));
  let heldPointer: number | undefined;
  let suppressHoldClick = false;
  return (
    <span
      class={[
        "chat-talk-control",
        { "chat-talk-control--holding": holding(), "chat-talk-control--modes": props.showCancel },
      ]}
      style={microphoneHoverStyle}
    >
      <Show when={!props.alternate} fallback={props.alternate}>
        <openclaw-tooltip
          prop:content={
            props.holdToRecord && !active() ? t("chat.composer.microphoneHold") : label()
          }
          prop:delay={MICROPHONE_HOVER_DELAY_MS}
        >
          <button
            class={[
              "chat-send-btn",
              active() ? "chat-send-btn--dictating" : "chat-send-btn--voice",
            ]}
            type="button"
            style={props.holdToRecord ? { "touch-action": "none" } : undefined}
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) {
                return;
              }
              suppressHoldClick = false;
              if (!props.holdToRecord || active()) {
                return;
              }
              props.onDirectDictationStart?.();
              if (props.readDictation?.()?.startDirect()) {
                heldPointer = event.pointerId;
                suppressHoldClick = true;
                event.currentTarget.setPointerCapture(event.pointerId);
              }
            }}
            onPointerUp={(event) => {
              if (heldPointer === event.pointerId) {
                heldPointer = undefined;
                void props.readDictation?.()?.finishActive();
              }
            }}
            onLostPointerCapture={(event) => {
              if (heldPointer === event.pointerId) {
                heldPointer = undefined;
                props.readDictation?.()?.cancel();
              }
            }}
            onContextMenu={(event) => {
              if (props.holdToRecord) {
                event.preventDefault();
              }
            }}
            onClick={(event: MouseEvent) => {
              event.preventDefault();
              if (event.detail > 0 && (suppressHoldClick || (props.holdToRecord && !active()))) {
                suppressHoldClick = false;
                return;
              }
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
            aria-pressed={active() ? "true" : "false"}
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
      <Show when={props.showCancel && (active() || props.readDictation?.()?.preparingClip)}>
        <openclaw-tooltip prop:content={t("chat.composer.cancelMicrophoneRecording")}>
          <button
            type="button"
            class="chat-send-btn chat-send-btn--voice"
            aria-label={t("chat.composer.cancelMicrophoneRecording")}
            onClick={() => props.readDictation?.()?.cancel()}
          >
            <Icon name="x" />
          </button>
        </openclaw-tooltip>
      </Show>
      <ComposerContent>{props.microphonePicker}</ComposerContent>
    </span>
  );
}

function primaryPointerDownRef(read: () => ((event: PointerEvent) => void) | undefined) {
  // Preserve input focus before native tooltip listeners run at the target.
  return nativeListener("pointerdown", (event) => read()?.(event), true);
}

export function ComposerDictationSendAction(props: {
  readDictation: () => ComposerDictationOwner;
  onSend: (submissionAction?: Event) => void;
  onPointerDown?: (event: PointerEvent) => void;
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
          ref={primaryPointerDownRef(() => props.onPointerDown)}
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
  props: Pick<ChatRunControlsProps, "canAbort" | "onAbort" | "onPrimaryActionPointerDown">,
) {
  return (
    <>
      {props.canAbort ? (
        <openclaw-tooltip>
          <span slot="content">
            <ShortcutHint
              label={t("chat.runControls.stop")}
              combo={KEYBOARD_SHORTCUT_COMBOS.escape}
            />
          </span>
          <button
            class="chat-send-btn chat-send-btn--stop"
            ref={primaryPointerDownRef(() => props.onPrimaryActionPointerDown)}
            onClick={() => props.onAbort?.()}
            disabled={!props.onAbort}
            aria-label={t("chat.runControls.stop")}
          >
            <Icon name="stop" />
            <span class="agent-chat__control-label">{t("chat.runControls.stop")}</span>
          </button>
        </openclaw-tooltip>
      ) : null}
    </>
  );
}

export function renderChatPrimaryActionsSolid(props: ChatRunControlsProps) {
  const MicrophonePicker = renderMicrophonePickerSolid;
  const microphonePicker = (
    <Show when={props.microphonePicker}>{(picker) => <MicrophonePicker {...picker()} />}</Show>
  );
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
        ref={primaryPointerDownRef(() => props.onPrimaryActionPointerDown)}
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
  const talkDisabled = () =>
    !props.voiceActive &&
    (!props.connected ||
      props.sending ||
      Boolean(props.submitDisabledReason) ||
      Boolean(props.readDictation?.()?.locksComposer));
  const activeCapture = () => props.readDictation?.();
  const clipSelected = () => {
    const capture = activeCapture();
    return capture?.locksComposer ? capture.recordingClip : props.microphonePicker?.mode === "clip";
  };
  const talkSelected = () =>
    props.microphonePicker?.mode === "talk" &&
    !activeCapture()?.locksComposer &&
    !activeCapture()?.preparingClip;
  const TalkButton = () => (
    <openclaw-tooltip
      prop:content={
        props.voiceActive || props.talkReady
          ? (props.submitDisabledReason ?? talkLabel())
          : t("chat.composer.realtimeTalkProviderUnavailable")
      }
    >
      <button
        class={[
          "chat-send-btn",
          props.voiceActive
            ? "chat-send-btn--voice-live"
            : "chat-send-btn--voice chat-send-btn--talk-idle",
          { "chat-send-btn--voice-error": voiceErrored() },
        ]}
        type="button"
        onClick={() => props.onToggleVoice?.()}
        disabled={talkDisabled() || (!props.voiceActive && !props.talkReady)}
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
  const AbortAction = renderChatAbortActionSolid;
  const VoiceButton = renderComposerVoiceButtonSolid;
  const PrimaryAction = () => (
    <>
      {props.readDictation?.()?.active && !clipSelected() ? (
        !props.submitDisabledReason || canSubmitBeforeChatHistory(props.draft) ? (
          <ComposerDictationSendAction
            readDictation={props.readDictation}
            onSend={props.onSend}
            onPointerDown={(event) => props.onPrimaryActionPointerDown?.(event)}
          />
        ) : (
          <SendAction />
        )
      ) : props.canAbort && !hasSendableContent() ? (
        <AbortAction {...props} />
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
          onDirectDictationStart={props.onDirectDictationStart}
          microphonePicker={microphonePicker}
          disabled={
            props.voiceActive ||
            !props.readDictation ||
            Boolean(props.readDictation()?.voiceClip || props.readDictation()?.preparingClip)
          }
          idleLabel={clipSelected() ? t("chat.composer.recordVoiceClip") : undefined}
          stopLabel={clipSelected() ? t("chat.composer.voiceClipStop") : undefined}
          holdToRecord={props.microphonePicker?.holdToRecord}
          showCancel={props.microphonePicker?.mode !== undefined}
          alternate={talkSelected() ? <TalkButton /> : undefined}
        />
      </Show>
      <Show when={!talkSelected() && props.onToggleVoice && (props.voiceActive || props.talkReady)}>
        <TalkButton />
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
      <span class="chat-mobile-primary-action chat-desktop-primary-action">
        {props.voiceActive ? <AbortAction {...props} /> : <PrimaryAction />}
      </span>
    </>
  );
}
