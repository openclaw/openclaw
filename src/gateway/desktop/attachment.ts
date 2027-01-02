import net from "node:net";
import {
  createWebSocketStream,
  WebSocket,
} from "../../../packages/gateway-client/src/websocket.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";

export type RfbAttachment =
  | { kind: "unix-socket"; socketPath: string }
  | { kind: "tcp"; host: "127.0.0.1"; port: number };

type RfbStreamAttachment = { kind: "stream"; streamId: string };

export type DesktopRfbAttachment =
  | RfbAttachment
  | RfbStreamAttachment
  | { kind: "websocket"; host: "127.0.0.1" | "::1"; port: number };

export function connectRfbAttachment(
  attachment: Exclude<DesktopRfbAttachment, RfbStreamAttachment>,
) {
  if (attachment.kind === "websocket") {
    const host = attachment.host === "::1" ? "[::1]" : attachment.host;
    return createWebSocketStream(
      new WebSocket(`ws://${host}:${attachment.port}/websockify`, {
        handshakeTimeout: resolveTimeoutMs("gateway.desktop-connect", 10_000),
        maxPayload: 16 * 1024 * 1024,
      }),
    );
  }
  return attachment.kind === "unix-socket"
    ? net.connect(attachment.socketPath)
    : net.connect(attachment.port, attachment.host);
}
