import { BoundedBuffer } from "../../../../src/shared/bounded-buffer.ts";
import type { TerminalConnection } from "./terminal-connection.ts";

const MAX_PENDING_INPUT_CHARS = 8 * 1024;
const TERMINAL_INPUT_DECODER = new TextDecoder();

export type StartupInputBuffer = BoundedBuffer<string>;

export function createTerminalStartupInput(
  connection: Pick<TerminalConnection, "input" | "resize">,
  getSessionId: () => string | undefined,
  captureDeliveryError: (action: "input" | "resize") => (error: unknown) => void,
  canSend: () => boolean,
  onSending: () => () => void = () => () => {},
) {
  const buffer = new BoundedBuffer<string>(
    MAX_PENDING_INPUT_CHARS,
    { mode: "latch" },
    (data) => data.length,
  );
  return {
    buffer,
    onData: (bytes: Uint8Array) => {
      if (!canSend()) {
        return;
      }
      const data = TERMINAL_INPUT_DECODER.decode(bytes);
      const sessionId = getSessionId();
      if (sessionId) {
        const onError = captureDeliveryError("input");
        const onDelivered = onSending();
        void connection.input(sessionId, data).then(onDelivered, onError);
      } else {
        buffer.push(data);
      }
    },
    onResize: ({ columns, rows }: { columns: number; rows: number }) => {
      const sessionId = getSessionId();
      if (sessionId && canSend()) {
        const onError = captureDeliveryError("resize");
        void connection.resize(sessionId, columns, rows).catch(onError);
      }
    },
  };
}
