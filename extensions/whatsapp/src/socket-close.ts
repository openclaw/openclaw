import type { WASocket } from "baileys";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { withTimeout } from "openclaw/plugin-sdk/time-runtime";

const SOCKET_CLOSE_TIMEOUT_MS = 15_000;

async function withCloseTimeout(
  task: Promise<unknown>,
  operationName: string,
  timeoutMs: number,
): Promise<void> {
  await withTimeout(task, timeoutMs, {
    message: `WhatsApp ${operationName} timed out`,
  });
}

async function waitForTransportClose(
  ws: Pick<WASocket["ws"], "isClosed" | "once" | "removeListener">,
  operation: unknown,
  operationName: string,
  timeoutMs: number,
): Promise<void> {
  let onClose: (() => void) | undefined;
  const closed = ws.isClosed
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        onClose = resolve;
        ws.once("close", onClose);
      });
  try {
    await withCloseTimeout(
      Promise.all([Promise.resolve(operation), closed]),
      operationName,
      timeoutMs,
    );
  } finally {
    if (onClose) {
      ws.removeListener("close", onClose);
    }
  }
}

export async function closeWhatsAppSocketAndWait(
  sock: Pick<WASocket, "end" | "ws">,
  reason: string,
  cfg?: OpenClawConfig,
): Promise<void> {
  const timeoutMs = resolveTimeoutMs("plugin.whatsapp.socket.close", SOCKET_CLOSE_TIMEOUT_MS, cfg);
  const errors: unknown[] = [];
  try {
    const endResult: unknown = sock.end(new Error(reason));
    if (sock.ws.isClosed || sock.ws.isClosing) {
      await waitForTransportClose(sock.ws, endResult, "socket end", timeoutMs);
    } else {
      await withCloseTimeout(Promise.resolve(endResult), "socket end", timeoutMs);
    }
  } catch (error) {
    errors.push(error);
  }
  if (sock.ws.isClosed) {
    return;
  }
  try {
    const closeResult: unknown = sock.ws.close();
    await waitForTransportClose(sock.ws, closeResult, "WebSocket close", timeoutMs);
  } catch (error) {
    errors.push(error);
  }
  if (sock.ws.isClosed) {
    return;
  }
  throw new AggregateError(errors, "WhatsApp socket close could not be confirmed");
}
