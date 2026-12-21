import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import type { MicrophoneMeterStatus } from "../talk/microphone-meter.ts";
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
            ) : props.readDictation()?.recordingAudio ? (
              t(
                current === "thinking"
                  ? "chat.composer.preparingAttachments"
                  : "chat.composer.recordingAudio",
              )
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
