import { WebSocket } from "../../packages/gateway-client/src/websocket.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import type { WorkerConnectionOptions } from "./worker-connection-contract.js";
import {
  resolveWorkerConnectionTarget,
  type WorkerConnectionEndpoint,
} from "./worker-connection-endpoint.js";
import { logWorkerStartupPhase } from "./worker-startup-timing.js";

/** Own a transport until the admission owner takes it; no hello is sent here. */
export function openWorkerConnectionSocket(
  endpoint: WorkerConnectionEndpoint,
  createSocket?: WorkerConnectionOptions["createSocket"],
) {
  const target = resolveWorkerConnectionTarget(endpoint);
  const options = { ...target.options, maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES };
  logWorkerStartupPhase("connect-start");
  const socket = createSocket
    ? createSocket(target.url, options)
    : new WebSocket(target.url, options);
  let error: Error | undefined;
  let taken = false;
  socket.on("error", (failure) => {
    error = failure;
  });
  socket.once("open", () => logWorkerStartupPhase("socket-open"));
  return {
    take() {
      if (taken) {
        return undefined;
      }
      taken = true;
      return { socket, error };
    },
    dispose() {
      if (!taken) {
        socket.terminate();
      }
    },
  };
}

export type WorkerConnectionSocket = ReturnType<typeof openWorkerConnectionSocket>;
