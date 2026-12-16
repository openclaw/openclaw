import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { composerInputHasFocus } from "../../../lib/composer-input.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import type { MicrophoneMeterStatus } from "../talk/microphone-meter.ts";
import type { createChatComposerContext } from "./chat-composer-frame.ts";
import type { ChatComposerState } from "./chat-composer-types.ts";
import { MicrophoneActivity } from "./chat-voice-activity.tsx";

const DICTATION_PERMISSION_HINT_DELAY_MS = 1_000;

function DictationStartingLabel() {
  const [slow, setSlow] = createSignal(false);
  onSettled(() => {
    const timer = globalThis.setTimeout(() => setSlow(true), DICTATION_PERMISSION_HINT_DELAY_MS);
    return () => globalThis.clearTimeout(timer);
  });
  return (
    <>
      {slow() ? t("chat.composer.microphoneAccessPending") : t("chat.composer.dictationStarting")}
    </>
  );
}

export function ActiveDictationStatus(props: {
  readDictation: () => ComposerDictationOwner | undefined;
}) {
  const phase = createMemo((): MicrophoneMeterStatus | null => {
    const dictation = props.readDictation();
    if (!dictation?.active && !dictation?.transcribing) {
      return null;
    }
    return dictation.connecting
      ? "connecting"
      : dictation.finalizing || !dictation.active
        ? "thinking"
        : "listening";
  });
  return (
    <Show when={phase()} keyed>
      {(current) => (
        <div
          class="agent-chat__dictation-status"
          data-transcribing={current === "thinking" ? "" : undefined}
          role={current === "listening" ? undefined : "status"}
          aria-live={current === "listening" ? undefined : "polite"}
          aria-atomic={current === "listening" ? undefined : "true"}
        >
          <span
            class={[
              "agent-chat__dictation-phase",
              { "agent-chat__dictation-phase--listening text-shimmer": current === "listening" },
            ]}
            style={{ "--text-shimmer-duration": "4s" }}
          >
            {current === "connecting" ? (
              <DictationStartingLabel />
            ) : current === "thinking" ? (
              t("chat.composer.dictationFinalizing")
            ) : (
              t("chat.composer.dictationListening")
            )}
          </span>
          <MicrophoneActivity
            status={current}
            inputLevel={current === "listening" ? props.readDictation()?.inputLevel : undefined}
          />
        </div>
      )}
    </Show>
  );
}

type DictationNoticeProps = {
  context: () => ReturnType<typeof createChatComposerContext>;
  state: ChatComposerState;
};

export function DictationRecoveryNotice(props: DictationNoticeProps) {
  return (
    <div
      class="agent-chat__composer-status agent-chat__composer-status-band agent-chat__composer-status-band--wrap"
      data-tone="info"
      onMouseDown={(event) => {
        if (event.button === 0 && composerInputHasFocus(props.state.composerTextarea)) {
          event.preventDefault();
        }
      }}
    >
      <span class="agent-chat__composer-status-text" role="status">
        {t("chat.composer.dictationRecovered")}
      </span>
      <button
        type="button"
        class="btn btn--sm"
        disabled={!props.context().dictation?.canInsertRecovered}
        onClick={() => props.context().dictation?.insertRecovered()}
      >
        {t("chat.composer.dictationInsertRecovered")}
      </button>
      <button
        type="button"
        class="btn btn--sm"
        disabled={!props.context().dictation?.canInsertRecovered}
        onClick={() => props.context().dictation?.dismissRecovered()}
      >
        {t("common.dismiss")}
      </button>
    </div>
  );
}

export function DictationRecordingNotice(props: DictationNoticeProps) {
  return (
    <div class="agent-chat__composer-actions">
      <Show
        when={props.context().supportsRecording || props.context().currentRecording?.included}
        fallback={<span>{t("chat.composer.dictationAudioUnavailable")}</span>}
      >
        <button
          type="button"
          class="btn btn--sm"
          aria-pressed={props.context().currentRecording?.included ? "true" : "false"}
          onClick={() =>
            props.state.updatePresentation((current) => {
              if (current.recording) {
                current.recording.included = !current.recording.included;
              }
            })
          }
        >
          {props.context().currentRecording?.included
            ? t("chat.composer.removeDictationAudio")
            : t("chat.composer.includeDictationAudio")}
        </button>
        <span>
          {props.context().currentRecording?.included
            ? props.context().supportsRecording
              ? t("chat.composer.dictationAudioAttached")
              : t("chat.composer.dictationAudioBlocked")
            : t("chat.composer.dictationTextOnly")}
        </span>
      </Show>
    </div>
  );
}
