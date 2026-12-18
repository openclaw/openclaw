import http, { type IncomingMessage } from "node:http";
import { vi } from "vitest";
import { markGatewayIngressTransport } from "./ingress-attribution.js";

export function observeOpenClawIdPeers(peers: ReadonlyMap<string, string>) {
  // oxlint-disable-next-line typescript/unbound-method -- The observer supplies the original server receiver.
  const emit = http.Server.prototype.emit;
  return vi.spyOn(http.Server.prototype, "emit").mockImplementation(function (
    this: http.Server,
    event,
    ...args
  ) {
    if (event === "upgrade" || event === "request") {
      const req = args[0] as IncomingMessage;
      const peerKey = req.headers.origin ? peers.get(req.headers.origin) : undefined;
      if (peerKey) {
        markGatewayIngressTransport(req, {
          kind: "openclaw-id-tunnel",
          peerKey,
          clientIp: "fd7a:115c:a1e0::1",
        });
      }
    }
    return emit.call(this, event, ...args);
  });
}
