import { parentPort, workerData } from "node:worker_threads";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { OpenAIQuicksilverSocketRuntime } from "./realtime-quicksilver-socket.runtime.js";
import type {
  QuicksilverSocketCommand,
  QuicksilverSocketMessage,
  QuicksilverSocketWorkerData,
} from "./realtime-quicksilver-socket.shared.js";

const port = parentPort;
if (!port) {
  throw new Error("GPT-Live socket runtime requires a worker thread");
}
// SAFETY: OpenAIQuicksilverWorkerSocket.create constructs this private worker-data contract.
const data = workerData as QuicksilverSocketWorkerData;
function post(message: QuicksilverSocketMessage): void {
  port!.postMessage(message, []);
}
try {
  const agent = Object.keys(process.env).some(
    (key) => /^(?:https?|all)_proxy$/i.test(key) && process.env[key],
  )
    ? (await import("openclaw/plugin-sdk/fetch-runtime")).createNodeProxyAgent({
        mode: "env",
        targetUrl: data.url,
      })
    : undefined;
  const socket = new WebSocket(data.url, {
    headers: data.options.headers,
    maxPayload: data.options.maxPayload,
    ...(agent ? { agent } : {}),
  });
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const runtime = new OpenAIQuicksilverSocketRuntime(
    socket,
    data,
    post,
    () => {
      if (closeTimer) {
        clearTimeout(closeTimer);
      }
      port!.close();
    },
    () => socket.bufferedAmount,
  );
  port.on("message", (command: QuicksilverSocketCommand) => {
    if (command.type === "close" && !closeTimer) {
      closeTimer = setTimeout(() => socket.terminate(), data.socketCloseTimeoutMs);
      closeTimer.unref();
    }
    runtime.command(command);
  });
} catch {
  post({ type: "error" });
  post({ type: "close", code: 1006, reason: "media startup failed" });
  port.close();
}
