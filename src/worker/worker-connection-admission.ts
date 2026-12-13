import { randomUUID } from "node:crypto";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { toStructuredErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { RawData } from "ws";
import { GatewayWebSocketTlsPinError } from "../../packages/gateway-client/src/websocket-transport.js";
import { WebSocket } from "../../packages/gateway-client/src/websocket.js";
import type {
  WorkerConnectParams,
  WorkerConnectRequestFrame,
  WorkerHelloOk,
  WorkerProtocolCloseReason,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import {
  validateWorkerAdmissionResponseFrame as validateAdmissionResponse,
  validateWorkerProtocolCloseReason as validateCloseReason,
} from "../../packages/gateway-protocol/src/worker-response-validators.js";
import {
  WorkerAdmissionError,
  WorkerConnectionInterruptedError,
  type WorkerConnectionOptions,
} from "./worker-connection-contract.js";
import {
  resolveWorkerConnectionTarget,
  WorkerConnectionEndpointError,
} from "./worker-connection-endpoint.js";
import { closeInvalidWorkerFrame } from "./worker-connection-frames.js";
import { logWorkerStartupPhase } from "./worker-startup-timing.js";

type WorkerConnectionAttemptOptions = {
  attemptTimeoutMs: number;
  connectionOptions: WorkerConnectionOptions;
  isCurrentGeneration: () => boolean;
  isTerminal: () => boolean;
  onSocket: (socket: WebSocket) => void;
  onAdmitting: () => void;
  onReady: (hello: WorkerHelloOk) => void;
  onReadyFrame: (frame: unknown, socket: WebSocket) => void;
  onSocketClosed: () => void;
  onReadyClose: (reason: WorkerProtocolCloseReason | undefined) => void;
};

function parseFrame(data: RawData): { ok: true; frame: unknown } | { ok: false } {
  try {
    return { ok: true, frame: JSON.parse(rawDataToString(data)) as unknown };
  } catch {
    return { ok: false };
  }
}

function parseCloseReason(data: Buffer): WorkerProtocolCloseReason | undefined {
  const reason = rawDataToString(data);
  return validateCloseReason(reason) ? reason : undefined;
}

function matchesAdmission(connectParams: WorkerConnectParams, hello: WorkerHelloOk): boolean {
  const expected = connectParams.admission;
  return (
    hello.environmentId === expected.environmentId &&
    hello.sessionId === expected.sessionId &&
    hello.ownerEpoch === expected.ownerEpoch &&
    hello.rpcSetVersion === expected.rpcSetVersion &&
    hello.protocolFeatures.length === expected.handshake.protocolFeatures.length &&
    hello.protocolFeatures.every((feature) => expected.handshake.protocolFeatures.includes(feature))
  );
}

export function isRetryableWorkerCloseReason(reason: WorkerProtocolCloseReason): boolean {
  return reason === "gateway-shutdown" || reason === "gateway-unavailable";
}

export function connectWorkerConnectionAttempt(
  options: WorkerConnectionAttemptOptions,
): Promise<WorkerHelloOk> {
  const connectionOptions = options.connectionOptions;
  const target = resolveWorkerConnectionTarget(connectionOptions.endpoint);
  const socketOptions = {
    ...target.options,
    maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
  };
  logWorkerStartupPhase("connect-start");
  const socket = connectionOptions.createSocket
    ? connectionOptions.createSocket(target.url, socketOptions)
    : new WebSocket(target.url, socketOptions);
  options.onSocket(socket);
  const admissionId = randomUUID();
  let admission: "pending" | "accepted" | "rejected" = "pending";
  let opened = false;
  const isActive = () =>
    options.isCurrentGeneration() &&
    !options.isTerminal() &&
    admission !== "rejected" &&
    socket.readyState === WebSocket.OPEN;

  return new Promise<WorkerHelloOk>((resolve, reject) => {
    let attemptTimeout: ReturnType<typeof setTimeout> | undefined;
    const rejectAttempt = (error: Error) => {
      if (admission !== "pending") {
        return;
      }
      admission = "rejected";
      if (attemptTimeout) {
        clearTimeout(attemptTimeout);
        attemptTimeout = undefined;
      }
      reject(error);
    };
    attemptTimeout = setTimeout(() => {
      rejectAttempt(
        new WorkerConnectionInterruptedError(
          opened ? "no hello within deadline" : "connect failed: opening handshake timed out",
        ),
      );
      socket.terminate();
    }, options.attemptTimeoutMs);
    attemptTimeout.unref?.();

    socket.on("error", (error) => {
      if (admission === "pending") {
        const kind = opened ? "admission interrupted" : "connect failed";
        rejectAttempt(
          error instanceof GatewayWebSocketTlsPinError
            ? new WorkerConnectionEndpointError(error.message)
            : new WorkerConnectionInterruptedError(
                `${kind}: ${toStructuredErrorObject(error).message}`,
              ),
        );
      }
    });
    socket.on("open", () => {
      logWorkerStartupPhase("socket-open");
      if (!isActive()) {
        socket.close();
        return;
      }
      options.onAdmitting();
      opened = true;
      const frame: WorkerConnectRequestFrame = {
        type: "req",
        id: admissionId,
        method: "connect",
        params: {
          ...connectionOptions.connectParams,
          minProtocol: PROTOCOL_VERSION,
          maxProtocol: PROTOCOL_VERSION,
        },
      };
      socket.send(JSON.stringify(frame), (error) => {
        if (error) {
          rejectAttempt(
            new WorkerConnectionInterruptedError(`admission send failed: ${error.message}`),
          );
          socket.terminate();
        } else if (isActive()) {
          connectionOptions.onHelloSent?.();
        }
      });
      logWorkerStartupPhase("hello-sent");
    });
    socket.on("message", (data: RawData) => {
      // Closing sockets can still deliver buffered frames after local stop or invalid input.
      if (!isActive()) {
        return;
      }
      if (admission === "pending") {
        logWorkerStartupPhase(
          "hello-frame-received",
          Array.isArray(data)
            ? data.reduce((total, part) => total + part.byteLength, 0)
            : data.byteLength,
        );
      }
      const parsed = parseFrame(data);
      if (!parsed.ok) {
        closeInvalidWorkerFrame(socket);
        return;
      }
      const frame = parsed.frame;
      if (admission === "pending") {
        if (!validateAdmissionResponse(frame) || frame.id !== admissionId) {
          closeInvalidWorkerFrame(socket);
          rejectAttempt(new WorkerAdmissionError("invalid-handshake", false));
          return;
        }
        if (!frame.ok) {
          const reason = frame.error.details.reason;
          rejectAttempt(
            new WorkerAdmissionError(
              reason,
              frame.error.retryable === true && isRetryableWorkerCloseReason(reason),
            ),
          );
          socket.terminate();
          return;
        }
        if (!matchesAdmission(connectionOptions.connectParams, frame.payload)) {
          closeInvalidWorkerFrame(socket);
          rejectAttempt(new WorkerAdmissionError("invalid-handshake", false));
          return;
        }
        logWorkerStartupPhase("hello-ok-received");
        admission = "accepted";
        if (attemptTimeout) {
          clearTimeout(attemptTimeout);
          attemptTimeout = undefined;
        }
        options.onReady(frame.payload);
        resolve(frame.payload);
        return;
      }
      options.onReadyFrame(frame, socket);
    });
    socket.on("close", (code, reason) => {
      if (!options.isCurrentGeneration()) {
        return;
      }
      options.onSocketClosed();
      const closeReason = parseCloseReason(reason);
      if (admission !== "accepted") {
        rejectAttempt(
          closeReason
            ? new WorkerAdmissionError(closeReason, isRetryableWorkerCloseReason(closeReason))
            : new WorkerConnectionInterruptedError(
                `${opened ? "admission interrupted" : "connect failed"}: socket closed (${code}) before hello`,
              ),
        );
        return;
      }
      options.onReadyClose(closeReason);
    });
  });
}
