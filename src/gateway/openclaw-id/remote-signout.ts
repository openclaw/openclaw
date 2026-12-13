import type { OpenClawIdAuthority } from "./authority.js";

type SignOutEffects = {
  captureConnections: (peerKeys: readonly string[]) => string[];
  closeConnections: (connectionIds: readonly string[], cause: "signed-out") => void;
};

export async function signOutTunnelPeer(
  peerKey: string,
  authority: OpenClawIdAuthority,
  effects: SignOutEffects | undefined,
  stateDir: string,
): Promise<boolean> {
  if (!effects) {
    throw new Error("Gateway sign-out is unavailable");
  }
  if (!(await authority.resolvePeer(peerKey))) {
    return false;
  }
  const { revokeDeviceToken } = await import("../../infra/device-pairing-tokens.js");
  const connections = effects.captureConnections([peerKey]);
  effects.closeConnections(connections, "signed-out");
  const tokens =
    authority.current()?.token_bindings?.filter((token) => token.peer_key === peerKey) ?? [];
  for (const token of tokens) {
    const result = await revokeDeviceToken({
      deviceId: token.device_id,
      role: token.role,
      baseDir: stateDir,
    });
    if (!result.ok && result.reason !== "unknown-device-or-role") {
      throw new Error("Could not revoke this browser's Gateway token");
    }
  }
  return true;
}
