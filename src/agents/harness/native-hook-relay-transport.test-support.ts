import { request as httpRequest } from "node:http";

/** Post to the relay's real bridge and hand back the live socket. */
export function openNativeHookRelayBridgeRequest(
  record: { hostname: string; port: number; token: string },
  payload: Record<string, unknown>,
): { destroy: () => void; failed: Promise<void> } {
  const body = JSON.stringify(payload);
  const req = httpRequest({
    hostname: record.hostname,
    method: "POST",
    path: "/invoke",
    port: record.port,
    headers: {
      authorization: `Bearer ${record.token}`,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    },
  });
  const failed = new Promise<void>((resolve) => {
    req.on("error", () => resolve());
    req.on("close", () => resolve());
  });
  req.end(body);
  return { destroy: () => req.destroy(), failed };
}

/**
 * Open an authenticated request that promises a body it never finishes sending.
 *
 * This is the shape a retired command takes when it has discovered the current
 * locator token but carries an identity the invocation owner would reject: the
 * bridge has authenticated it and matched the live registration, yet nothing
 * about the run it belongs to has been read, let alone admitted.
 */
export function openUnadmittedNativeHookRelayBridgeRequest(record: {
  hostname: string;
  port: number;
  token: string;
}): { destroy: () => void; sent: Promise<void>; failed: Promise<void> } {
  const req = httpRequest({
    hostname: record.hostname,
    method: "POST",
    path: "/invoke",
    port: record.port,
    headers: {
      authorization: `Bearer ${record.token}`,
      "content-type": "application/json",
      "content-length": 512,
    },
  });
  const failed = new Promise<void>((resolve) => {
    req.on("error", () => resolve());
    req.on("close", () => resolve());
  });
  const sent = new Promise<void>((resolve) => {
    req.write("{", () => resolve());
  });
  return { destroy: () => req.destroy(), sent, failed };
}
