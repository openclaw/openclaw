import { createMemo, createSignal, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ChatSendShortcut } from "../../../app/settings.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { isMobileBrowserPlatform, keepMobileReturnNative } from "../../../lib/browser-platform.ts";
import { preserveComposerActionTarget } from "../../../lib/composer-input.ts";
import {
  clearCompositionEnd,
  isComposingKeyboardEvent,
  recordCompositionEnd,
} from "../../../lib/ime.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { liveValue } from "../../../lib/reactive/live-value.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import { showToast } from "../../../lib/toast.ts";
import type { ChatSessionCompanionThread } from "../chat-session-companion.ts";
import {
  createDirectDictationTextarea,
  DirectDictationControl,
} from "../composer-direct-dictation.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { createChatAttachmentInputHandle } from "./chat-attachment-inputs.ts";
import { ChatAttachmentInputs } from "./chat-attachment-inputs.tsx";
import { handleChatAttachmentPaste } from "./chat-attachments.ts";
import { AttachmentPreview, AttachmentReadStatus } from "./chat-attachments.tsx";
import {
  adjustTextareaHeight,
  handleTextareaOverflowInteraction,
  handleTextareaOverflowScroll,
  disconnectTextareaOverflowObserver,
  observeTextareaOverflow,
  paneDomId,
  scheduleTextareaHeightAdjustment,
} from "./chat-composer-dom.ts";
import { createComposerEmojiMenu } from "./chat-composer-emoji-state.ts";
import { EmojiMenu } from "./chat-composer-emoji.tsx";
import { ChatComposerPlusMenu } from "./chat-composer-plus-menu.tsx";
import { ChatModelControls } from "./chat-model-controls.tsx";
import type { ChatModelControlsProps } from "./chat-model-controls.types.ts";
import { ComposerDictationStatus } from "./chat-voice-activity.tsx";
import { DirectDictationView } from "./direct-dictation-view.tsx";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

const SIDE_CHAT_QUESTION_MAX_LENGTH = 400;
const stoppingByClient = new WeakMap<GatewayBrowserClient, Set<string>>();
const [stopRevision, bumpStopRevision] = createSignal(0);

export function sessionRailQuestion(companion: ChatSessionCompanionThread): string {
  return (
    companion.draft.trim() ||
    (companion.attachments?.some((attachment) => attachment.mimeType.startsWith("image/"))
      ? t("chat.rail.askImageQuestion")
      : companion.attachments?.some((attachment) => attachment.selectionAnnotation)
        ? t("chat.rail.askSelectionQuestion")
        : "")
  );
}

/**
 * Side chat questions use the main composer's affordances that apply to a
 * read-only companion: image attachments, emoji shortcodes, dictation, and the
 * model and effort pickers, which choose Side chat's own model per question.
 * Session-scoped controls (commands, permissions, Talk) stay with the main chat.
 */
export function SessionRailComposer(props: {
  sessionKey: string;
  agentId?: string | null;
  companion: ChatSessionCompanionThread;
  modelControls?: ChatModelControlsProps;
  client: GatewayBrowserClient | null;
  connected: boolean;
  presented: boolean;
  pending: boolean;
  sendShortcut: ChatSendShortcut;
  inputDeviceId?: string;
  attachmentProps: ChatAttachmentControlsProps;
  submit: () => void;
  onDraftChange?: (draft: string) => void;
  textareaRef: (element: HTMLTextAreaElement) => void;
}) {
  let textarea: HTMLTextAreaElement | undefined;
  let composing = false;
  const paneId = () => `side-chat:${props.sessionKey}`;
  const emojiMenu = createComposerEmojiMenu();
  const inputHandle = createChatAttachmentInputHandle();
  const [plusMenuOpen, setPlusMenuOpen] = createSignal(false);
  const [settled, setSettled] = createSignal(false);
  const application = useOptionalApplication();
  const dictationControl = new DirectDictationControl({
    textarea: createDirectDictationTextarea(() => textarea ?? null),
    getClient: () => props.client,
    isConnected: () => props.connected,
    // Follow-ups stay editable while an answer is pending; submit owns that gate.
    canCommit: () => props.connected,
    onMessage: (message) => props.onDraftChange?.(message),
    onError: (message) => showToast({ severity: "error", message }),
    onSubmit: () => props.submit(),
    onOpenDictationSettings: application ? () => application.navigate("talk") : undefined,
  });
  const dictation = projectOwner(dictationControl, (owner) => owner);
  onSettled(() => {
    if (textarea) {
      observeTextareaOverflow(textarea);
      scheduleTextareaHeightAdjustment(textarea);
    }
    setSettled(true);
    return () => {
      emojiMenu.dispose();
      dictationControl.dispose();
      if (textarea) {
        disconnectTextareaOverflowObserver(textarea);
      }
    };
  });
  const pendingAskId = () => props.companion.turns.find((turn) => turn.status === "pending")?.askId;
  const stopping = createMemo(() => {
    stopRevision();
    const askId = pendingAskId();
    const client = props.client;
    return (
      askId !== undefined && client !== null && stoppingByClient.get(client)?.has(askId) === true
    );
  });
  const stop = async () => {
    const askId = pendingAskId();
    const client = props.client;
    if (!client || !askId) {
      return;
    }
    let stoppingAskIds = stoppingByClient.get(client);
    if (stoppingAskIds?.has(askId)) {
      return;
    }
    if (!stoppingAskIds) {
      stoppingAskIds = new Set();
      stoppingByClient.set(client, stoppingAskIds);
    }
    stoppingAskIds.add(askId);
    bumpStopRevision((revision) => revision + 1);
    try {
      await client.request("sessions.companion.reset", {
        sessionKey: props.sessionKey,
        ...(props.agentId ? { agentId: props.agentId } : {}),
        cancelAskId: askId,
      });
    } catch {
      if (props.client === client && pendingAskId() === askId) {
        showToast({ severity: "error", message: t("chat.rail.askStopFailed") });
      }
    } finally {
      stoppingAskIds.delete(askId);
      bumpStopRevision((revision) => revision + 1);
    }
  };
  const dictationActive = createMemo(() => dictation.read().active);
  // Dictation admission reads these inputs synchronously; a changed input re-prepares it.
  const dictationRevision = createMemo(() => ({
    revision: dictation.revision(),
    client: props.client,
    connected: props.connected,
  }));
  const visibleDraft = createMemo(() => {
    dictation.revision();
    return dictationControl.previewDraft() ?? props.companion.draft;
  });
  const draftRef = liveValue<HTMLTextAreaElement>(visibleDraft, scheduleTextareaHeightAdjustment);
  // The dictated preview reaches the draft only on commit, so submission finishes it first.
  const submit = () => {
    const active = dictationControl.dictation;
    if (!active?.active) {
      props.submit();
      return;
    }
    if (active.finalizing) {
      return;
    }
    const sessionKey = props.sessionKey;
    void active.finishActive().then(() => {
      if (props.sessionKey === sessionKey) {
        props.submit();
      }
    });
  };
  const keydown = (event: KeyboardEvent) => {
    if (keepMobileReturnNative(event)) {
      return;
    }
    if (isComposingKeyboardEvent(event) || emojiMenu.handleKeydown(event, paneId())) {
      return;
    }
    const matches = props.sendShortcut === "enter" || event.metaKey || event.ctrlKey;
    if (event.key === "Enter" && !event.shiftKey && matches) {
      event.preventDefault();
      if (!event.repeat) {
        submit();
      }
    }
  };
  return (
    <form
      class={[
        "agent-chat__input chat-session-rail__composer",
        { "agent-chat__input--dictating": dictationActive() },
      ]}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onOpenclaw-composer-dismiss-invocations={() => emojiMenu.dismiss(textarea ?? null)}
    >
      <EmojiMenu args={[emojiMenu, paneId(), textarea ?? null]} />
      <ChatAttachmentInputs
        {...props.attachmentProps}
        inputHandle={inputHandle}
        cameraActive={props.presented}
      />
      <AttachmentPreview {...props.attachmentProps} readRevision={props.attachmentProps} />
      <AttachmentReadStatus
        pendingReads={props.attachmentProps.attachmentReads?.pendingReads ?? 0}
      />
      <div class="agent-chat__composer-lede">
        <Show when={props.companion.commentsSaving}>
          <div class="muted chat-session-rail__save-status" role="status">
            {t("common.saving")}
          </div>
        </Show>
      </div>
      <div class="agent-chat__composer-input-row">
        <label class="agent-chat__composer-combobox chat-session-rail__prompt">
          <textarea
            class="chat-session-rail__input"
            rows="1"
            maxlength={SIDE_CHAT_QUESTION_MAX_LENGTH}
            autocomplete="off"
            aria-label={t("chat.rail.askLabel")}
            enterkeyhint="enter"
            aria-keyshortcuts={
              isMobileBrowserPlatform()
                ? undefined
                : props.sendShortcut === "enter"
                  ? "Enter"
                  : "Control+Enter Meta+Enter"
            }
            aria-autocomplete="list"
            aria-controls={emojiMenu.open ? paneDomId(paneId(), "emoji-menu-listbox") : undefined}
            aria-activedescendant={emojiMenu.activeId(paneId()) ?? undefined}
            placeholder={t("chat.rail.askPlaceholder")}
            disabled={!props.connected}
            readonly={dictationActive()}
            onPaste={(event) => {
              if (props.connected) {
                handleChatAttachmentPaste(event, props.attachmentProps, { imagesOnly: true });
                if (event.defaultPrevented) {
                  event.stopPropagation();
                }
              }
            }}
            onKeyDown={(event) => {
              handleTextareaOverflowInteraction(event);
              keydown(event);
            }}
            onBeforeInput={(event) => {
              handleTextareaOverflowInteraction(event);
              emojiMenu.complete(event, props.connected && !composing);
            }}
            onCompositionStart={(event) => {
              handleTextareaOverflowInteraction(event);
              composing = true;
              emojiMenu.close();
            }}
            onWheel={handleTextareaOverflowInteraction}
            onPointerDown={handleTextareaOverflowInteraction}
            onScroll={handleTextareaOverflowScroll}
            onCompositionEnd={(event) => {
              recordCompositionEnd(event);
              composing = false;
              emojiMenu.update(event.currentTarget);
            }}
            onKeyUp={(event) => {
              clearCompositionEnd(event);
              emojiMenu.handleKeyup(event);
            }}
            onBlur={(event) => {
              handleTextareaOverflowInteraction(event);
              clearCompositionEnd(event);
              composing = false;
              emojiMenu.close();
            }}
            onInput={(event) => {
              handleTextareaOverflowInteraction(event);
              if (dictationActive()) {
                return;
              }
              adjustTextareaHeight(event.currentTarget);
              props.onDraftChange?.(event.currentTarget.value);
              emojiMenu.update(event.currentTarget, !composing);
            }}
            ref={[
              draftRef,
              (element) => {
                textarea = element;
                props.textareaRef(element);
              },
            ]}
          />
          <span class="agent-chat__composer-placeholder" aria-hidden="true">
            {t("chat.rail.askPlaceholder")}
          </span>
        </label>
      </div>
      <div class="agent-chat__composer-footer" onMouseDown={preserveComposerActionTarget}>
        <div class="agent-chat__composer-lead">
          <ChatComposerPlusMenu
            menu={{
              attachments: props.attachmentProps,
              inputHandle,
              disabled: !props.connected || dictationActive(),
              open: plusMenuOpen(),
              view: "root",
              toolOverrides: null,
              onOpenChange: setPlusMenuOpen,
              onViewChange: () => {},
            }}
          />
        </div>
        <div class="agent-chat__composer-trail">
          <Show when={props.modelControls}>
            {(controls) => (
              <div class="agent-chat__composer-controls">
                <div class="chat-composer-model-control">
                  <ChatModelControls {...controls()} />
                </div>
              </div>
            )}
          </Show>
          <ComposerDictationStatus readDictation={() => dictation.read().dictation} />
          <div class="agent-chat__composer-actions">
            {/* Preparing dictation starts capability reads and follows the settled rail. */}
            <Show when={settled()}>
              <DirectDictationView
                control={dictationControl}
                ownerKey={props.sessionKey}
                inputDeviceId={props.inputDeviceId}
                renderRevision={dictationRevision()}
              />
            </Show>
            <Show
              when={pendingAskId() && props.client}
              fallback={
                <Show when={!dictationActive()}>
                  <button
                    class="chat-send-btn"
                    type="submit"
                    aria-label={t("chat.rail.askSubmit")}
                    disabled={
                      !props.connected ||
                      props.pending ||
                      Boolean(props.attachmentProps.attachmentReads?.pendingReads) ||
                      !sessionRailQuestion(props.companion)
                    }
                  >
                    <Icon name="arrowUp" />
                  </button>
                </Show>
              }
            >
              <button
                class="chat-send-btn chat-send-btn--stop"
                type="button"
                aria-label={t("chat.rail.askStop")}
                title={t("chat.rail.askStop")}
                aria-busy={stopping() ? "true" : "false"}
                disabled={!props.connected || stopping()}
                onClick={() => void stop()}
              >
                {stopping() ? (
                  <span class="btn__spinner" aria-hidden="true" />
                ) : (
                  <Icon name="stop" />
                )}
              </button>
            </Show>
          </div>
        </div>
      </div>
    </form>
  );
}
