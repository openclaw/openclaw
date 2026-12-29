import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import { listApprovedPairedDeviceRoles } from "../../infra/device-pairing-identity.js";
import type { PairedDevice } from "../../infra/device-pairing.types.js";

export type DeviceTokenBinding = {
  device_id: string;
  role: string;
  peer_key: string;
  bound_at: number;
};

export type DeviceTokenBindingOwner = {
  lookup(deviceId: string, role: string): string | undefined;
  record(deviceId: string, role: string, peerKey: string): Promise<void>;
  forget(tokens: ReadonlyArray<{ deviceId: string; role: string; peerKey: string }>): Promise<void>;
  reportMismatch(event: {
    deviceId: string;
    role: string;
    boundTo: string | undefined;
    presentedFrom: string | undefined;
  }): void;
};

type DeviceTokenPeerRefusal = "device-token-peer-mismatch" | "device-token-bindings-unreadable";

let owner: DeviceTokenBindingOwner | "unreadable" | undefined;
let loading: Promise<void> = Promise.resolve();

export function openclawIdPeerKeyOf(attribution: {
  kind: string;
  peerKey?: string;
}): string | undefined {
  return attribution.kind === "openclaw-id-tunnel" ? attribution.peerKey : undefined;
}

export function setDeviceTokenBindingOwner(
  next: DeviceTokenBindingOwner | "unreadable" | undefined,
): void {
  owner = next;
}

export function setDeviceTokenBindingsLoading(next: Promise<void>): void {
  loading = next;
}

export async function prepareDeviceTokenBindingLookup(): Promise<
  (deviceId: string, role: string) => string | undefined
> {
  await loading;
  return (deviceId, role) => {
    if (owner === "unreadable") {
      throw new Error("OpenClaw ID device-token bindings are unavailable");
    }
    return owner?.lookup(deviceId, role);
  };
}

export async function checkDeviceTokenPeer(params: {
  deviceId: string;
  role: string;
  peerKey: string | undefined;
}): Promise<{ ok: true } | { ok: false; reason: DeviceTokenPeerRefusal }> {
  await loading;
  if (!owner) {
    return { ok: true };
  }
  if (owner === "unreadable") {
    return { ok: false, reason: "device-token-bindings-unreadable" };
  }
  let boundTo: string | undefined;
  try {
    boundTo = owner.lookup(params.deviceId, params.role);
  } catch {
    return { ok: false, reason: "device-token-bindings-unreadable" };
  }
  if (boundTo === undefined && params.peerKey === undefined) {
    return { ok: true };
  }
  if (boundTo !== undefined && boundTo === params.peerKey) {
    return { ok: true };
  }
  owner.reportMismatch({
    deviceId: params.deviceId,
    role: params.role,
    boundTo,
    presentedFrom: params.peerKey,
  });
  return { ok: false, reason: "device-token-peer-mismatch" };
}

export function isOpenClawIdBrowserDevice(
  device: Pick<PairedDevice, "clientId" | "role" | "roles">,
): boolean {
  return (
    device.clientId === GATEWAY_CLIENT_IDS.CONTROL_UI &&
    !listApprovedPairedDeviceRoles(device).includes("node")
  );
}

export function hasOpenClawIdOperatorBinding(deviceId: string): boolean {
  if (!owner || owner === "unreadable") {
    return false;
  }
  try {
    return owner.lookup(deviceId, "operator") !== undefined;
  } catch {
    return false;
  }
}

export async function recordTokenlessOpenClawIdOperator(
  deviceId: string,
  peerKey: string,
): Promise<void> {
  if (!owner || owner === "unreadable") {
    return;
  }
  try {
    if (owner.lookup(deviceId, "operator") !== peerKey) {
      await owner.record(deviceId, "operator", peerKey);
    }
  } catch {}
}

export async function forgetDeviceTokenBindings(
  deviceId: string,
  roles: readonly string[],
): Promise<void> {
  if (!owner || owner === "unreadable") {
    return;
  }
  const current = owner;
  const tokens = roles.flatMap((role) => {
    const peerKey = current.lookup(deviceId, role);
    return peerKey ? [{ deviceId, role, peerKey }] : [];
  });
  if (tokens.length > 0) {
    await current.forget(tokens);
  }
}

export async function recordDeviceTokenPeer(params: {
  deviceId: string;
  role: string;
  peerKey: string | undefined;
}): Promise<void> {
  if (!params.peerKey) {
    return;
  }
  if (!owner || owner === "unreadable") {
    throw new Error("OpenClaw ID device-token bindings are unavailable; refusing a relayed token");
  }
  await owner.record(params.deviceId, params.role, params.peerKey);
}
