import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { createSignal, onSettled, Show } from "solid-js";
import { loadSettings } from "../../../app/settings.ts";
import "../../../components/modal-dialog.tsx";
import { DialogHeader } from "../../../components/solid/dialog-header.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { formatUiError } from "../../../lib/format-error.ts";
import { pcm16Wav, WAV_HEADER_BYTES } from "../../../lib/pcm-wav.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { showToast } from "../../../lib/toast.ts";
import { floatToPcm16, RealtimeTalkPcmInputPump } from "../talk/audio.ts";
import { RealtimeTalkInputOwner } from "../talk/input.ts";
import {
  attachmentReservationBytes,
  chatAttachmentBatchBytes,
} from "./chat-attachment-admission.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { currentAttachments } from "./chat-attachment-draft.ts";
import { appendChatAttachmentFiles, stagedAttachmentBytes } from "./chat-attachments.ts";

export function AudioRecorder(props: {
  controls: ChatAttachmentControlsProps;
  onClose: () => void;
}) {
  const [seconds, setSeconds] = createSignal<number>();
  let cancelButton!: HTMLButtonElement;
  const pump = new RealtimeTalkPcmInputPump();
  const input = new RealtimeTalkInputOwner((message) => fail(message));
  let context: AudioContext | undefined;
  let closed = false;
  let samples = 0;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const release = () => {
    closed = true;
    pump.stop();
    input.stop();
    void context?.close();
    context = undefined;
  };
  const cancel = () => {
    release();
    props.onClose();
  };
  const fail = (message: string) => {
    if (!closed) {
      cancel();
      showToast({ message, severity: "error" });
    }
  };
  const stop = (atLimit = false) => {
    if (!context || !samples) {
      return;
    }
    const rate = context.sampleRate;
    cancel();
    const wav = pcm16Wav(new Blob(chunks), rate);
    const file = new File([wav], `recording-${Date.now()}.wav`, { type: wav.type });
    if (appendChatAttachmentFiles([file], props.controls, { recordedAudio: true }) && atLimit) {
      showToast({ message: t("chat.composer.recordingLimit"), severity: "info" });
    }
  };
  const start = async () => {
    const limits = props.controls.attachmentLimits;
    const attachments = currentAttachments(props.controls);
    const recordingBytes = chatAttachmentBatchBytes(
      attachments.filter((item) => item.recordedAudio),
    );
    const bytes = attachmentReservationBytes(
      MAX_AUDIO_BYTES - recordingBytes,
      "audio/wav",
      limits,
      (limits?.maxBatchBytes ?? Infinity) - stagedAttachmentBytes(props.controls, attachments),
    );
    const capacity = Math.floor((bytes - WAV_HEADER_BYTES) / 2);
    if (capacity < 1) {
      fail(t("chat.attachments.tooLargeToast"));
      return;
    }
    try {
      context = new AudioContext({ sampleRate: 24_000 });
      const rate = context.sampleRate;
      const [stream] = await Promise.all([
        input.open(loadSettings().realtimeTalkInputDeviceId),
        context.resume(),
      ]);
      if (!closed) {
        const onSamples = (frame: Float32Array) => {
          const part = frame.subarray(0, capacity - samples);
          chunks.push(floatToPcm16(part));
          samples += part.length;
          setSeconds(Math.floor(samples / rate));
          if (samples === capacity) {
            stop(true);
          }
        };
        pump.start(stream, context, onSamples);
      }
    } catch (error) {
      fail(formatUiError(error, t("chat.composer.microphoneAccessFailed")));
    }
  };
  onSettled(() => {
    const signal = props.controls.readSignal ?? props.controls.attachmentReads?.readSignal;
    if (signal?.aborted) {
      cancel();
      return undefined;
    }
    const stopAbort = signal && listen(signal, "abort", cancel);
    const stopHide = listen(window, "pagehide", cancel);
    void start();
    return () => {
      stopAbort?.();
      stopHide();
      release();
    };
  });
  return (
    <openclaw-modal-dialog
      label={t("chat.composer.recordAudio")}
      prop:initialFocus={() => cancelButton}
      onModal-cancel={cancel}
      style={{ "--openclaw-modal-width": "380px" }}
    >
      <section class="oc-dialog">
        <DialogHeader title={t("chat.composer.recordAudio")} onClose={cancel} />
        <div class="oc-dialog__body">
          <Show
            when={seconds() !== undefined}
            fallback={<span role="status">{t("chat.composer.microphoneAccessPending")}</span>}
          >
            <div>
              <span role="status">{t("chat.composer.recordingAudio")}</span>{" "}
              <span role="timer">
                {Math.floor((seconds() ?? 0) / 60)}:{String((seconds() ?? 0) % 60).padStart(2, "0")}
              </span>
            </div>
          </Show>
        </div>
        <openclaw-modal-actions class="oc-dialog__footer">
          <button
            type="button"
            class="btn"
            ref={(element) => (cancelButton = element)}
            onClick={cancel}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            class="btn primary"
            disabled={seconds() === undefined}
            onClick={() => stop()}
          >
            <Icon name="stop" />
            {t("chat.composer.stopRecording")}
          </button>
        </openclaw-modal-actions>
      </section>
    </openclaw-modal-dialog>
  );
}
