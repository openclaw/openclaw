import type { OpenClawIdAuthority } from "./authority.js";
import {
  setDeviceTokenBindingOwner,
  setDeviceTokenBindingsLoading,
} from "./device-token-binding.js";

export function createTokenBindingPublisher(params: {
  authority: () => Promise<OpenClawIdAuthority>;
  log: { warn: (message: string) => void };
  closed: () => boolean;
}) {
  const publish = (owner: OpenClawIdAuthority) => {
    if (params.closed()) {
      return;
    }
    setDeviceTokenBindingOwner({
      lookup: (deviceId, role) => owner.tokenBinding(deviceId, role),
      record: (deviceId, role, peerKey) => owner.bindToken(deviceId, role, peerKey),
      forget: (tokens) => owner.unbindTokens(tokens),
      reportMismatch: (event) =>
        params.log.warn(
          `openclaw-id: security: refused device token for ${event.deviceId} (${event.role}) presented from ${event.presentedFrom ?? "a non-tunnel connection"}; bound to ${event.boundTo ?? "no tunnel key"}`,
        ),
    });
  };

  const load = async () => {
    try {
      const owner = await params.authority();
      if ((await owner.load())?.token_bindings?.length) {
        publish(owner);
      }
    } catch (error) {
      if (params.closed()) {
        return;
      }
      setDeviceTokenBindingOwner("unreadable");
      params.log.warn(
        `openclaw-id: security: could not read device-token bindings; refusing device tokens until the Gateway restarts or OpenClaw ID turns on: ${String(error)}`,
      );
    }
  };

  return {
    publish,
    loadAtStart(): Promise<void> {
      const loaded = load();
      setDeviceTokenBindingsLoading(loaded);
      return loaded;
    },
  };
}
