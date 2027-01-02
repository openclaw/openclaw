import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerOptionalEnglish } from "../../../i18n/locales/en-chat-composer-optional.ts";
import { UserFacingError } from "../../../lib/format-error.ts";
import { registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import {
  deviceIssueFromError,
  mediaDeviceErrorName,
  realtimeTalkDeviceIssueMessage,
  type RealtimeTalkDeviceKind,
} from "./input.ts";

registerEnglishCatalog(registerChatComposerOptionalEnglish);

function realtimeTalkAbortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Realtime Talk input cancelled", "AbortError");
}

export class RealtimeTalkSelectedMicrophoneError extends Error {
  constructor() {
    super(t("chat.composer.selectedMicrophoneUnavailable"));
    this.name = "RealtimeTalkSelectedMicrophoneError";
  }
}

async function openRealtimeTalkMedia(
  kind: RealtimeTalkDeviceKind,
  selectedDeviceId: string | undefined,
  signal?: AbortSignal,
): Promise<MediaStream> {
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices?.getUserMedia) {
    throw new Error(
      !globalThis.isSecureContext
        ? realtimeTalkDeviceIssueMessage("insecure-context", kind)
        : t(
            kind === "audioinput"
              ? "chat.composer.realtimeTalkRequiresMicrophone"
              : "chat.composer.cameraAccessFailed",
          ),
    );
  }
  const deviceId = selectedDeviceId?.trim();
  let acquisition: MediaStream;
  try {
    if (signal?.aborted) {
      throw realtimeTalkAbortReason(signal);
    }
    const request = devices.getUserMedia(
      kind === "audioinput"
        ? {
            audio: {
              autoGainControl: true,
              echoCancellation: true,
              noiseSuppression: true,
              ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
            },
          }
        : { video: deviceId ? { deviceId: { exact: deviceId } } : true },
    );
    try {
      acquisition = await racePromiseWithAbortSignal(request, signal, realtimeTalkAbortReason);
    } catch (error) {
      if (signal?.aborted) {
        void request.then(
          (stream) => stream.getTracks().forEach((track) => track.stop()),
          () => undefined,
        );
        throw realtimeTalkAbortReason(signal);
      }
      throw error;
    }
  } catch (error) {
    if (signal?.aborted) {
      throw realtimeTalkAbortReason(signal);
    }
    const errorName = mediaDeviceErrorName(error);
    if (kind === "audioinput" && (!errorName || errorName === "AbortError")) {
      throw error;
    }
    if (
      deviceId &&
      (errorName === "OverconstrainedError" ||
        (kind === "audioinput" && errorName === "NotReadableError"))
    ) {
      throw kind === "audioinput"
        ? new RealtimeTalkSelectedMicrophoneError()
        : new Error(t("chat.composer.selectedCameraUnavailable"));
    }
    throw new UserFacingError(realtimeTalkDeviceIssueMessage(deviceIssueFromError(error), kind), {
      cause: error,
    });
  }
  if (signal?.aborted) {
    acquisition.getTracks().forEach((track) => track.stop());
    throw realtimeTalkAbortReason(signal);
  }
  return acquisition;
}

export class RealtimeTalkInputOwner {
  private controller: AbortController | null = null;
  private media: MediaStream | null = null;
  private microphoneMuted = false;

  constructor(
    private onEnded: (detail: string) => void,
    private readonly onConnecting?: (detail?: string) => void,
  ) {}

  get stream(): MediaStream | null {
    return this.media;
  }

  /** Disabled tracks send silence, so the call stays connected while muted. */
  setMuted(muted: boolean): void {
    this.microphoneMuted = muted;
    for (const track of this.media?.getAudioTracks() ?? []) {
      track.enabled = !muted;
    }
  }

  hasEchoCancellation(): boolean {
    return (
      this.stream
        ?.getAudioTracks()
        .some((track) => track.getSettings?.().echoCancellation === true) === true
    );
  }

  requireStream(): MediaStream {
    const media = this.media;
    if (!media) {
      throw new Error(t("chat.composer.microphoneStopped"));
    }
    return media;
  }

  adopt(onEnded: (detail: string) => void): MediaStream {
    const media = this.requireStream();
    this.onEnded = onEnded;
    return media;
  }

  async open(inputDeviceId: string | undefined): Promise<MediaStream> {
    this.stop();
    const controller = new AbortController();
    this.controller = controller;
    try {
      this.onConnecting?.(t("chat.composer.microphoneAccessPending"));
      const media = await openRealtimeTalkMedia("audioinput", inputDeviceId, controller.signal);
      if (controller.signal.aborted) {
        media.getTracks().forEach((track) => track.stop());
        throw realtimeTalkAbortReason(controller.signal);
      }
      this.media = media;
      if (this.microphoneMuted) {
        this.setMuted(true);
      }
      const onEnded = () => {
        if (this.controller !== controller) {
          return;
        }
        this.stop();
        this.onEnded(t("chat.composer.microphoneStopped"));
      };
      for (const track of media.getTracks()) {
        listen(track, "ended", onEnded, { signal: controller.signal });
      }
      this.onConnecting?.();
      return media;
    } catch (error) {
      if (this.controller === controller) {
        this.stop();
      }
      throw error;
    }
  }

  stop(): void {
    const controller = this.controller;
    const media = this.media;
    this.controller = null;
    this.media = null;
    controller?.abort();
    media?.getTracks().forEach((track) => track.stop());
  }
}

export async function openRealtimeTalkCamera(
  videoDeviceId: string | undefined,
  options: { signal?: AbortSignal } = {},
): Promise<MediaStream> {
  return openRealtimeTalkMedia("videoinput", videoDeviceId, options.signal);
}
