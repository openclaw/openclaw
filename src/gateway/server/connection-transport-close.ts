import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { WEBSOCKET_CLOSE_GRACE_MS } from "../server-constants.js";
import type { GatewayConnectionTransport } from "./connection-transport.js";

const closingTransports = new WeakSet<GatewayConnectionTransport>();

export function closeGatewayTransportWithGrace(
  socket: GatewayConnectionTransport,
  code: number,
  reason: string,
): void {
  if (closingTransports.has(socket)) {
    return;
  }
  closingTransports.add(socket);
  const handleClose = () => {
    clearTimeout(fallback);
    socket.off("close", handleClose);
    closingTransports.delete(socket);
  };
  const terminate = () => {
    try {
      socket.terminate();
    } catch {}
  };
  socket.once("close", handleClose);
  const fallback = setTimeout(
    terminate,
    resolveTimeoutMs("gateway.websocket-close-grace", WEBSOCKET_CLOSE_GRACE_MS),
  ).unref();
  try {
    socket.close(code, reason);
  } catch {
    clearTimeout(fallback);
    terminate();
  }
}
