import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { isNativeAudioFileHint } from "@openclaw/media-core/mime";
import { loadSettings } from "../../../app/settings.ts";
import { pcm16Wav, WAV_HEADER_BYTES } from "../../../lib/pcm-wav.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { showToast } from "../../../lib/toast.ts";
import { captureRecording } from "../recording-binding.ts";
import {
  floatToPcm16,
  measureRealtimeTalkAudioFrame,
  RealtimeTalkPcmInputPump,
} from "../talk/audio.ts";
import { RealtimeTalkInputOwner } from "../talk/capture.ts";
import { RealtimeTalkLevelSignal } from "../talk/level.ts";
import {
  attachmentReservationBytes,
  chatAttachmentBatchBytes,
} from "./chat-attachment-admission.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import { currentAttachments } from "./chat-attachment-draft.ts";
import { appendChatAttachmentFiles, stagedAttachmentBytes } from "./chat-attachments.ts";

export function createComposerAudioRecorder(
  controls: ChatAttachmentControlsProps,
  callbacks: { ready: () => void; cancel: (message?: string) => void; limit: () => void },
  recordingRevision?: string,
) {
  const binding = captureRecording(controls.recordingHost?.(), recordingRevision);
  const inputLevel = new RealtimeTalkLevelSignal();
  const pump = new RealtimeTalkPcmInputPump();
  const input = new RealtimeTalkInputOwner((message) => callbacks.cancel(message));
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let context: AudioContext | undefined;
  const cancel = () => {
    lifetime.abort();
    pump.stop();
    input.stop();
    void context?.close();
    context = undefined;
  };
  const start = async () => {
    const limits = controls.attachmentLimits;
    const attachments = currentAttachments(controls);
    const audioBytes = chatAttachmentBatchBytes(
      attachments.filter(
        (item) =>
          item.recordedAudio ||
          (item.origin && isNativeAudioFileHint(item.mimeType, item.fileName)),
      ),
    );
    const bytes = attachmentReservationBytes(
      MAX_AUDIO_BYTES - audioBytes,
      "audio/wav",
      limits,
      (limits?.maxBatchBytes ?? Infinity) - stagedAttachmentBytes(controls, attachments),
    );
    const capacity = Math.floor((bytes - WAV_HEADER_BYTES) / 2);
    if (capacity < 1) {
      callbacks.cancel(t("chat.attachments.tooLargeToast"));
      return;
    }

    const scope = controls.readSignal ?? controls.attachmentReads?.readSignal;
    const config = controls.uploadConfig;
    if (
      !config?.current.audioRecordingsEnabled ||
      !config.current.uploadsEnabled ||
      scope?.aborted
    ) {
      callbacks.cancel();
      return;
    }
    const unsubscribe = config.subscribe((next) => {
      if (!next.audioRecordingsEnabled || !next.uploadsEnabled) {
        callbacks.cancel();
      }
    });
    listen(signal, "abort", unsubscribe, { once: true });
    if (scope) {
      listen(scope, "abort", () => callbacks.cancel(), { signal });
    }
    listen(window, "pagehide", () => callbacks.cancel(), { signal });
    context = new AudioContext({ sampleRate: 24000 });
    const [stream] = await Promise.all([
      input.open(loadSettings().realtimeTalkInputDeviceId),
      context.resume(),
    ]);
    if (signal.aborted || !context) {
      return;
    }
    let samples = 0;
    const captureFrame = (frame: Float32Array) => {
      if (signal.aborted || !frame.length) {
        return;
      }
      const part = frame.subarray(0, capacity - samples);
      chunks.push(floatToPcm16(part));
      samples += part.length;
      inputLevel.set(measureRealtimeTalkAudioFrame(part).peak);
      if (chunks.length === 1) {
        callbacks.ready();
      }
      if (samples === capacity) {
        callbacks.limit();
      }
    };
    pump.start(stream, context, captureFrame, 256);
  };
  const finish = async (atLimit: boolean) => {
    const rate = context?.sampleRate;
    cancel();
    if (!rate || !chunks.length) {
      return false;
    }
    const wav = pcm16Wav(new Blob(chunks), rate);
    const file = new File([wav], `recording-${Date.now()}.wav`, { type: wav.type });
    return new Promise<boolean>((resolve) => {
      const admitted = appendChatAttachmentFiles([file], controls, {
        recordedAudio: true,
        recordingRevision: binding?.tag ?? recordingRevision,
        recordingBinding: binding?.binding,
        onSettled: (clip) =>
          resolve(
            Boolean(clip && currentAttachments(controls).some((item) => item.id === clip.id)),
          ),
      });
      if (!admitted) {
        resolve(false);
      } else if (atLimit) {
        showToast({ message: t("chat.composer.recordingLimit"), severity: "info" });
      }
    });
  };
  return { start, finish, cancel, inputLevel };
}
