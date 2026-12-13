// Device-token bindings: which tunnel device key each issued token belongs to.
import type { StoredClaw } from "./claw-store.js";

export type DeviceTokenRef = { deviceId: string; role: string; peerKey: string };

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The serialized writes over the claw record's token bindings. */
export function createTokenBindingOperations(owner: {
  serialize: <T>(work: () => Promise<T>) => Promise<T>;
  load: () => Promise<StoredClaw | undefined>;
  commit: (record: StoredClaw) => Promise<void>;
}) {
  const { serialize, load, commit } = owner;
  return {
    /** Records (or replaces) the device key a token was issued to. */
    bindToken(deviceId: string, role: string, peerKey: string): Promise<void> {
      return serialize(async () => {
        const current = await load();
        if (!current) {
          return;
        }
        const others = (current.token_bindings ?? []).filter(
          (binding) => binding.device_id !== deviceId || binding.role !== role,
        );
        await commit({
          ...current,
          token_bindings: [
            ...others,
            { device_id: deviceId, role, peer_key: peerKey, bound_at: nowSeconds() },
          ],
        });
      });
    },

    /** Drops the bindings of tokens whose revocation was confirmed. */
    unbindTokens(tokens: readonly DeviceTokenRef[]): Promise<void> {
      return serialize(async () => {
        const current = await load();
        const confirmed = (binding: { device_id: string; role: string; peer_key: string }) =>
          tokens.some(
            (token) =>
              token.deviceId === binding.device_id &&
              token.role === binding.role &&
              token.peerKey === binding.peer_key,
          );
        if (current && (current.token_bindings ?? []).some(confirmed)) {
          await commit({
            ...current,
            token_bindings: (current.token_bindings ?? []).filter((binding) => !confirmed(binding)),
          });
        }
      });
    },

    /** Drops the bindings of removed device keys; returns the (device, role) tokens to revoke. */
    unbindPeers(peerKeys: readonly string[]): Promise<Array<{ deviceId: string; role: string }>> {
      return serialize(async () => {
        const current = await load();
        const removed = (current?.token_bindings ?? []).filter((binding) =>
          peerKeys.includes(binding.peer_key),
        );
        if (current && removed.length > 0) {
          await commit({
            ...current,
            token_bindings: (current.token_bindings ?? []).filter(
              (binding) => !peerKeys.includes(binding.peer_key),
            ),
          });
        }
        return removed.map((binding) => ({ deviceId: binding.device_id, role: binding.role }));
      });
    },
  };
}
