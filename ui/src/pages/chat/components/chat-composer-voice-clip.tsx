import { Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { generateAttachmentId } from "../attachment-payload-store.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";

export function ComposerVoiceClip(props: {
  context: ReturnType<typeof createChatComposerContext>;
}) {
  return (
    <>
      <Show when={props.context.dictation?.preparingClip}>
        <div class="chat-composer-voice-clip" role="status">
          {t("chat.composer.voiceClipPreparing")}
        </div>
      </Show>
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
                  disabled={!props.context.canSendVoiceClip}
                  onClick={(event) =>
                    props.context.sendVoiceClip(event, (draft, recording) => ({
                      attachment: {
                        id: generateAttachmentId(),
                        mimeType: "audio/wav",
                        fileName: "voice-clip.wav",
                        dataUrl: recording.dataUrl,
                        inputMode: "native",
                      },
                      // A transcribed slash command remains message content.
                      message: recording.transcript
                        ? [
                            draft,
                            `${t("chat.composer.voiceClipTranscript")}: ${recording.transcript}`,
                          ]
                            .filter(Boolean)
                            .join("\n\n")
                        : draft,
                    }))
                  }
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
            onClick={() => props.context.discardStagedVoiceAudio()}
          >
            {t("chat.composer.voiceClipTranscriptOnly")}
          </button>
        </div>
      </Show>
    </>
  );
}
