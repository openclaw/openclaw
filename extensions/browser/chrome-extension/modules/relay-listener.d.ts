export type RelayListenerKind = "relay" | "gateway";
export type RelayListenerAudience = `${RelayListenerKind}:${number}`;
export function relayListenerAudience(kind: RelayListenerKind, port: number): RelayListenerAudience;
export function isRelayListenerAudience(
  value: unknown,
  kind?: RelayListenerKind,
): value is RelayListenerAudience;
export function extensionRelayListenerKind(url: URL): RelayListenerKind;
export function storedExtensionRelayAudience(url: URL): RelayListenerAudience | undefined;
