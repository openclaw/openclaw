import { Show } from "solid-js";
import { registerChatDictationEnglish } from "../../../i18n/locales/en-chat-dictation.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { generateAttachmentId } from "../attachment-payload-store.ts";
import { adjustTextareaHeight } from "./chat-composer-dom.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";

registerEnglishCatalog(registerChatDictationEnglish);

export function ComposerVoiceClip(props: {
  context: ReturnType<typeof createChatComposerContext>;
}) {
  const canSend = (draft: string) =>
    props.context.nativeAudioCanSend(draft) && props.context.canSubmitDraft(draft, true);
  const sendClip = (event: MouseEvent) => {
    const context = props.context;
    const { props: composer, state, dictation } = context;
    const clip = dictation?.voiceClip;
    const draft = context.skillMenuHost.getDraft();
    if (
      !dictation ||
      !clip ||
      !canSend(draft) ||
      !composer.onAttachmentsChange ||
      state.composerDraftScope !== context.draftScope
    ) {
      return;
    }
    if (
      composer.onAttachmentsChange([
        ...context.readAttachments(),
        {
          id: generateAttachmentId(),
          mimeType: "audio/wav",
          fileName: "voice-clip.wav",
          dataUrl: clip.dataUrl,
          inputMode: "native",
        },
      ]) === false
    ) {
      return;
    }
    // A transcribed slash command remains message content.
    const message = clip.transcript
      ? [draft, `${t("chat.composer.voiceClipTranscript")}: ${clip.transcript}`]
          .filter(Boolean)
          .join("\n\n")
      : draft;
    dictation.dismissClip();
    if (state.composerTextarea) {
      state.composerTextarea.value = message;
      adjustTextareaHeight(state.composerTextarea);
    }
    context.submitDraft(message, event);
  };
  return (
    <>
      <Show when={props.context.dictation?.voiceClip}>
        {(clip) => (
          <section
            class="chat-composer-voice-clip"
            aria-label={t("chat.composer.voiceClipPreview")}
          >
            <audio
              controls
              preload="metadata"
              src={clip().dataUrl}
              aria-label={t("chat.composer.voiceClipPreview")}
            />
            <div>
              <strong>{t("chat.composer.voiceClipTranscript")}</strong>
              <div>{clip().transcript || t("chat.composer.voiceClipNoTranscript")}</div>
            </div>
            <p role="status">
              {t(
                props.context.nativeAudioSupported
                  ? "chat.composer.voiceClipNativeReady"
                  : "chat.composer.voiceClipUnsupported",
              )}
            </p>
            <div class="chat-composer-voice-clip__actions">
              <button
                type="button"
                class="btn btn--sm"
                onClick={() => props.context.dictation?.dismissClip()}
              >
                {t("chat.composer.voiceClipDismiss")}
              </button>
              <button
                type="button"
                class="btn btn--sm"
                disabled={!clip().transcript}
                onClick={() => props.context.dictation?.useClipTranscript()}
              >
                {t("chat.composer.voiceClipTranscriptOnly")}
              </button>
              <Show when={props.context.nativeAudioSupported}>
                <button
                  type="button"
                  class="btn btn--sm primary"
                  disabled={!canSend(props.context.visibleDraft)}
                  onClick={sendClip}
                >
                  {t("chat.composer.voiceClipSendAudio")}
                </button>
              </Show>
            </div>
          </section>
        )}
      </Show>
      <Show when={props.context.stagedVoiceClip && !props.context.nativeAudioSupported}>
        <div class="chat-composer-voice-clip">
          <p role="status">{t("chat.composer.voiceClipUnsupported")}</p>
          <button
            type="button"
            class="btn btn--sm"
            onClick={() => {
              const context = props.context;
              context.props.onAttachmentsChange?.(
                context.readAttachments().filter((item) => item.inputMode !== "native"),
              );
            }}
          >
            {t("chat.composer.voiceClipTranscriptOnly")}
          </button>
        </div>
      </Show>
    </>
  );
}
