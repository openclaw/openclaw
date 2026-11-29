import { t } from "../../../i18n/index.ts";
import type {
  RealtimeTalkDeviceDiscovery,
  RealtimeTalkDeviceIssue,
  RealtimeTalkDeviceKind,
  RealtimeTalkInputDevice,
} from "./input.ts";

function normalizeDevices(
  devices: MediaDeviceInfo[],
  kind: RealtimeTalkDeviceKind,
): RealtimeTalkInputDevice[] {
  const normalized: RealtimeTalkInputDevice[] = [];
  const seen = new Set<string>();
  for (const device of devices) {
    const deviceId = device.deviceId.trim();
    // Chromium exposes a synthetic `default` alias. The picker already owns a
    // provider-neutral System default entry, so listing the alias duplicates it.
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

export function mediaDeviceErrorName(error: unknown): string | undefined {
  // WebKit shipped OverconstrainedError as Error instead of DOMException.
  if (error instanceof DOMException) {
    return error.name;
  }
  return error instanceof Error && error.name === "OverconstrainedError" ? error.name : undefined;
}

export function deviceIssueFromError(error: unknown): RealtimeTalkDeviceIssue {
  return deviceIssueByMediaErrorName.get(mediaDeviceErrorName(error) ?? "") ?? "failed";
}

/** The browser has enumerated devices. Only the current picker may request a permission probe. */
export async function completeDeviceDiscovery(
  devices: MediaDevices,
  entries: MediaDeviceInfo[],
  kind: RealtimeTalkDeviceKind,
  requestPermission: () => boolean,
): Promise<RealtimeTalkDeviceDiscovery> {
  const permissionRequired = deviceDetailsHidden(entries, kind);
  // Permission intent belongs to the caller's live surface, not the earlier
  // enumeration. There is no asynchronous gap between this check and the probe.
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
