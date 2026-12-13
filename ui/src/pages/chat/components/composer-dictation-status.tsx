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
  const recording = () => props.readDictation()?.failedRecording;
  const recovery = () => !props.readDictation()?.active && recording();
  return (
    <Show when={phase() || recovery()}>
      <div
        class="agent-chat__dictation-status"
        data-transcribing={phase() === "thinking" ? "" : undefined}
        data-recovery={recording() ? "" : undefined}
        role={phase() === "listening" ? undefined : "status"}
        aria-live={phase() === "listening" ? undefined : "polite"}
        aria-atomic={phase() === "listening" ? undefined : "true"}
      >
        <Show when={recording()}>
          <span class="agent-chat__dictation-failure" role="alert">
            {t("chat.dictation.retained", {
              number: String(props.readDictation()?.failedRecording?.recordingNumber ?? 1),
            })}
            :{" "}
            {props.readDictation()?.failedRecording?.failureMessage ??
              t("chat.composer.dictationFailed")}
          </span>
        </Show>
        <Show when={phase()}>
          <span
            class={[
              "agent-chat__dictation-phase",
              { "agent-chat__dictation-phase--listening text-shimmer": phase() === "listening" },
            ]}
            style={{ "--text-shimmer-duration": "4s" }}
          >
            {props.readDictation()?.failedRecording?.retrying ? (
              t("chat.dictation.retrying")
            ) : phase() === "connecting" ? (
              <DictationStartingLabel />
            ) : phase() === "thinking" ? (
              t("chat.composer.dictationFinalizing")
            ) : (
              t("chat.composer.dictationListening")
            )}
          </span>
        </Show>
        <Show when={phase()} keyed>
          {(current) => (
            <MicrophoneActivity
              status={current}
              inputLevel={current === "listening" ? props.readDictation()?.inputLevel : undefined}
            />
          )}
        </Show>
        <Show when={recovery()}>
          <button
            type="button"
            class="btn btn--sm"
            aria-label={t("chat.dictation.retrySelected", {
              number: String(props.readDictation()?.failedRecording?.recordingNumber ?? 1),
            })}
            disabled={props.readDictation()?.failedRecording?.retrying}
            onClick={() => void props.readDictation()?.retry()}
          >
            {t("chat.dictation.retry")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            aria-label={t("chat.dictation.saveSelected", {
              number: String(props.readDictation()?.failedRecording?.recordingNumber ?? 1),
            })}
            onClick={() => props.readDictation()?.failedRecording?.saveRecording()}
          >
            {t("chat.dictation.save")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            aria-label={t("chat.dictation.discardSelected", {
              number: String(props.readDictation()?.failedRecording?.recordingNumber ?? 1),
            })}
            onClick={() => props.readDictation()?.discardRecovery()}
          >
            {t("chat.dictation.discard")}
          </button>
        </Show>
      </div>
    </Show>
  );
}
