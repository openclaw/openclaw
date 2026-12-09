import type { IrohHomeRelayStatus } from "./addon.js";

/** What the child reports about its relay. */
export type RelayState = { online: boolean; denied: string | null; url?: string };

/** Folds one home relay status update into the reported state. */
export function nextRelayState(previous: RelayState, relays: IrohHomeRelayStatus[]): RelayState {
  const online = relays.some((relay) => relay.connected);
  const reason = relays.find((relay) => relay.authDeniedReason)?.authDeniedReason ?? null;
  const url = relays.find((relay) => relay.connected)?.url ?? relays[0]?.url ?? previous.url;
  const denied = reason ?? (url === previous.url ? previous.denied : null);
  return { online, denied: online ? null : denied, url };
}
