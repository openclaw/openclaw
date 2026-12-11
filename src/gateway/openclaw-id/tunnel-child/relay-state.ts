import type { IrohHomeRelayStatus } from "./addon.js";

/** What the child reports about its relay. */
export type RelayState = {
  online: boolean;
  denied: string | null;
  error: string | null;
  url?: string;
};

/** Folds one home relay status update into the reported state. */
export function nextRelayState(previous: RelayState, relays: IrohHomeRelayStatus[]): RelayState {
  const online = relays.some((relay) => relay.connected);
  const reason = relays.find((relay) => relay.authDeniedReason)?.authDeniedReason ?? null;
  const url = relays.find((relay) => relay.connected)?.url ?? relays[0]?.url ?? previous.url;
  const denied = reason ?? (url === previous.url ? previous.denied : null);
  // Older relays cannot classify negotiation failures. Keep the unknown-cause
  // message actionable without interpreting an unstable dependency error string.
  const failure = relays.find((relay) => relay.protocolIncompatible || relay.lastError);
  const error = reason
    ? null
    : failure?.protocolIncompatible
      ? "The relay doesn’t support OpenClaw’s relay protocol. Ask its operator to upgrade to Iroh 1.6.0 or later and configure its public relay_urls."
      : failure?.lastError
        ? "The relay connection failed. Check that it’s reachable and runs Iroh 1.6.0 or later with its public relay_urls configured."
        : url === previous.url
          ? previous.error
          : null;
  return { online, denied: online ? null : denied, error: online ? null : (error ?? null), url };
}
