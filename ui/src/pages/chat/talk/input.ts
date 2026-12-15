import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { UserFacingError } from "../../../lib/format-error.ts";
import { listen } from "../../../lib/reactive/listener.ts";

registerChatComposerEnglish();

export type RealtimeTalkInputDevice = {
  deviceId: string;
  label: string;
};

export type RealtimeTalkCameraDevice = RealtimeTalkInputDevice;

const deviceIssueMessageKeys = {
  "insecure-context": [
    "chat.composer.microphoneInsecureContext",
    "chat.composer.cameraInsecureContext",
  ],
  "list-unsupported": [
    "chat.composer.microphoneListUnsupported",
    "chat.composer.cameraListUnsupported",
  ],
  "none-found": ["chat.composer.microphoneNoneFound", "chat.composer.cameraNoneFound"],
  "permission-blocked": [
    "chat.composer.microphonePermissionBlocked",
    "chat.composer.cameraPermissionBlocked",
  ],
  busy: ["chat.composer.microphoneBusy", "chat.composer.cameraBusy"],
  "page-inactive": ["chat.composer.microphonePageInactive", "chat.composer.cameraPageInactive"],
  failed: ["chat.composer.microphoneAccessFailed", "chat.composer.cameraAccessFailed"],
} as const;

export type RealtimeTalkDeviceIssue = keyof typeof deviceIssueMessageKeys;

type RealtimeTalkDeviceDiscovery = {
  devices: RealtimeTalkInputDevice[];
  permissionRequired: boolean;
  issue: RealtimeTalkDeviceIssue | null;
};

type RealtimeTalkDeviceKind = "audioinput" | "videoinput";

function normalizeDevices(
  devices: MediaDeviceInfo[],
  kind: RealtimeTalkDeviceKind,
): RealtimeTalkInputDevice[] {
  const normalized: RealtimeTalkInputDevice[] = [];
  const seen = new Set<string>();
  for (const device of devices) {
    const deviceId = device.deviceId.trim();
    if (device.kind !== kind || !deviceId || deviceId === "default" || seen.has(deviceId)) {
      continue;
    }
    seen.add(deviceId);
    normalized.push({
      deviceId,
      label:
        device.label.trim() ||
        t(
          kind === "audioinput"
            ? "chat.composer.microphoneFallback"
            : "chat.composer.cameraFallback",
          { number: String(normalized.length + 1) },
        ),
    });
  }
  return normalized;
}

function deviceDetailsHidden(devices: MediaDeviceInfo[], kind: RealtimeTalkDeviceKind): boolean {
  const inputs = devices.filter((device) => device.kind === kind);
  return inputs.length === 0 || inputs.some((device) => !device.deviceId || !device.label);
}

const deviceIssueByMediaErrorName = new Map<string, RealtimeTalkDeviceIssue>([
  ["NotAllowedError", "permission-blocked"],
  ["NotFoundError", "none-found"],
  ["NotReadableError", "busy"],
  ["InvalidStateError", "page-inactive"],
]);

function mediaDeviceErrorName(error: unknown): string | undefined {
  if (error instanceof DOMException) {
    return error.name;
  }
  return error instanceof Error && error.name === "OverconstrainedError" ? error.name : undefined;
}

function deviceIssueFromError(error: unknown): RealtimeTalkDeviceIssue {
  return deviceIssueByMediaErrorName.get(mediaDeviceErrorName(error) ?? "") ?? "failed";
}

export function realtimeTalkDeviceIssueMessage(
  issue: RealtimeTalkDeviceIssue,
  kind: RealtimeTalkDeviceKind,
): string {
  const [microphoneKey, cameraKey] = deviceIssueMessageKeys[issue];
  return t(kind === "audioinput" ? microphoneKey : cameraKey);
}

export function isRealtimeTalkMicrophoneIssueMessage(detail: string): boolean {
  return Object.values(deviceIssueMessageKeys).some(
    ([microphoneKey]) => t(microphoneKey) === detail,
  );
}

export function observeRealtimeTalkDevices(onChange: () => void): () => void {
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices?.addEventListener) {
    return () => undefined;
  }
  return listen(devices, "devicechange", onChange);
}

export function describeRealtimeTalkInputError(error: unknown): string {
  return realtimeTalkDeviceIssueMessage(deviceIssueFromError(error), "audioinput");
}

async function discoverRealtimeTalkDevices(
  requestPermission: () => boolean,
  kind: RealtimeTalkDeviceKind,
): Promise<RealtimeTalkDeviceDiscovery> {
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices?.enumerateDevices) {
    const issue = !globalThis.isSecureContext ? "insecure-context" : "list-unsupported";
    return { devices: [], permissionRequired: false, issue };
  }
  const permissionRequestedAtStart = requestPermission();
  let entries: MediaDeviceInfo[];
  try {
    entries = await devices.enumerateDevices();
  } catch (error) {
    if (!permissionRequestedAtStart && requestPermission()) {
      return discoverRealtimeTalkDevices(requestPermission, kind);
    }
    return { devices: [], permissionRequired: false, issue: deviceIssueFromError(error) };
  }
  const permissionRequired = deviceDetailsHidden(entries, kind);
  if (!permissionRequired || !devices.getUserMedia || !requestPermission()) {
    return { devices: normalizeDevices(entries, kind), permissionRequired, issue: null };
  }

  try {
    const probe = await devices.getUserMedia(
      kind === "audioinput" ? { audio: true } : { video: true },
    );
    probe.getTracks().forEach((track) => track.stop());
    entries = await devices.enumerateDevices();
    return {
      devices: normalizeDevices(entries, kind),
      permissionRequired: deviceDetailsHidden(entries, kind),
      issue: null,
    };
  } catch (error) {
    return {
      devices: normalizeDevices(entries, kind),
      permissionRequired,
      issue: deviceIssueFromError(error),
    };
  }
}

export async function discoverRealtimeTalkInputs(
  requestPermission: () => boolean,
): Promise<RealtimeTalkDeviceDiscovery> {
  return discoverRealtimeTalkDevices(requestPermission, "audioinput");
}

export async function discoverRealtimeTalkCameras(
  requestPermission: () => boolean,
): Promise<RealtimeTalkDeviceDiscovery> {
  return discoverRealtimeTalkDevices(requestPermission, "videoinput");
}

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
    if (deviceId && errorName === "OverconstrainedError") {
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

  constructor(
    private onEnded: (detail: string) => void,
    private readonly onConnecting?: (detail?: string) => void,
  ) {}

  get stream(): MediaStream | null {
    return this.media;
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
