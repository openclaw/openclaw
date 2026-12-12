/** Canonical listener identity, independent of a tunnel or proxy's client-facing URL. */
export function relayListenerAudience(kind, port) {
  if (
    (kind !== "relay" && kind !== "gateway") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("invalid browser relay listener");
  }
  return `${kind}:${port}`;
}

export function isRelayListenerAudience(value, kind) {
  if (typeof value !== "string") {
    return false;
  }
  const match = /^(relay|gateway):([1-9][0-9]{0,4})$/.exec(value);
  return Boolean(match && (!kind || match[1] === kind) && Number(match[2]) <= 65535);
}

export function extensionRelayListenerKind(url) {
  if (url.pathname === "/extension") {
    return "relay";
  }
  if (url.pathname === "/browser/extension") {
    return "gateway";
  }
  throw new Error("unsupported browser relay route");
}

/** Existing plaintext pairings may trust their stored port, never a peer's claim. */
export function storedExtensionRelayAudience(url) {
  return url.protocol === "ws:"
    ? relayListenerAudience(extensionRelayListenerKind(url), Number(url.port || 80))
    : undefined;
}
