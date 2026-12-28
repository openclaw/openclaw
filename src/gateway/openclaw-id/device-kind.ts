import type { StoredClaw } from "./claw-store.js";
import type { ClientTrust } from "./client-trust.js";

export const DEVICE_KINDS = [
  "iPhone",
  "iPad",
  "Mac",
  "Windows PC",
  "Android",
  "Linux",
  "Browser",
] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

const PLACEHOLDER_LABELS = new Set(["Device", "Web browser"]);

export function deviceKindOf(client: {
  platform?: string;
  deviceFamily?: string;
  userAgent?: string;
}): DeviceKind {
  const { platform = "", deviceFamily = "", userAgent = "" } = client;
  const reported = `${deviceFamily} ${platform}`;
  if (/ipad/iu.test(reported)) {
    return "iPad";
  }
  if (/iphone/iu.test(reported)) {
    return "iPhone";
  }
  if (/android/iu.test(`${reported} ${userAgent}`)) {
    return "Android";
  }
  if (/\bmac|darwin/iu.test(reported)) {
    return "Mac";
  }
  if (/\bwin/iu.test(reported)) {
    return "Windows PC";
  }
  return /linux/iu.test(reported) ? "Linux" : "Browser";
}

export function recordDeviceKind(trust: ClientTrust, peerKey: string, kind: DeviceKind) {
  const known = trust.subjects.some((s) => s.devices.some((d) => d.peerKey === peerKey));
  if (!known || trust.deviceKinds?.[peerKey] === kind) {
    return null;
  }
  return { ...trust, deviceKinds: { ...trust.deviceKinds, [peerKey]: kind } };
}

export function deviceLabel(
  trust: Pick<ClientTrust, "deviceKinds">,
  device: { peerKey: string; label?: string },
): string | undefined {
  if (device.label && !PLACEHOLDER_LABELS.has(device.label)) {
    return device.label;
  }
  const saved = trust.deviceKinds?.[device.peerKey];
  return DEVICE_KINDS.find((kind) => kind === saved) ?? device.label;
}

export function recoveryUsesOf(
  record: Pick<StoredClaw, "client_trust" | "member_recovery_uses"> | undefined,
) {
  const { client_trust: trust, member_recovery_uses: uses = [] } = record ?? {};
  return trust
    ? uses.map((use) =>
        Object.assign({}, use, {
          deviceLabel:
            deviceLabel(trust, { peerKey: use.peerKey, label: use.deviceLabel }) ?? use.deviceLabel,
        }),
      )
    : uses;
}
