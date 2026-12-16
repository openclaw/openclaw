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
  type WorkerAdmissionResponseValidation,
  validateWorkerAdmissionResponseFrameTolerant as validateAdmissionResponse,
} from "../../packages/gateway-protocol/src/worker-hello-tolerance.js";
import { validateWorkerProtocolCloseReason as validateCloseReason } from "../../packages/gateway-protocol/src/worker-response-validators.js";
import { recordWorkerAdmissionRejection } from "./worker-admission-rejection.js";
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

/** Render one value for a diagnostic warning without dumping a payload-sized object. */
function renderDiagnosticValue(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

function warnAdmissionRejection(detail: string | undefined): void {
  process.emitWarning(
    detail
      ? `worker admission response rejected: ${detail}`
      : "worker admission response rejected without a diagnosable field",
  );
}

/**
 * A valid frame is only accepted for the admission request this attempt sent. The Gateway masks the
 * wire reason, so the response id delta has to be named here to stay diagnosable.
 */
export function describeAdmissionRejection(
  validated: WorkerAdmissionResponseValidation,
  admissionId: string,
): string | undefined {
  if (!validated.ok) {
    return validated.error;
  }
  if (validated.frame.id === admissionId) {
    return undefined;
  }
  return `id expected ${renderDiagnosticValue(admissionId)} got ${renderDiagnosticValue(validated.frame.id)}`;
}

/**
 * The worker rejects the whole admission on any field delta and the Gateway masks the wire reason,
 * so this local warning is the only place where the failing field becomes visible.
 */
export function describeAdmissionMismatch(
  connectParams: WorkerConnectParams,
  hello: WorkerHelloOk,
): string {
  const expected = connectParams.admission;
  const problems: string[] = [];
  const reportDelta = (field: string, want: unknown, got: unknown) => {
    problems.push(
      `${field} expected ${renderDiagnosticValue(want)} got ${renderDiagnosticValue(got)}`,
    );
  };
  if (hello.environmentId !== expected.environmentId) {
    reportDelta("environmentId", expected.environmentId, hello.environmentId);
  }
  if (hello.sessionId !== expected.sessionId) {
    reportDelta("sessionId", expected.sessionId, hello.sessionId);
  }
  if (hello.ownerEpoch !== expected.ownerEpoch) {
    reportDelta("ownerEpoch", expected.ownerEpoch, hello.ownerEpoch);
  }
  if (hello.rpcSetVersion !== expected.rpcSetVersion) {
    reportDelta("rpcSetVersion", expected.rpcSetVersion, hello.rpcSetVersion);
  }
  const expectedFeatures = expected.handshake.protocolFeatures;
  if (hello.protocolFeatures.length !== expectedFeatures.length) {
    problems.push(
      `protocolFeatures count expected ${expectedFeatures.length} got ${hello.protocolFeatures.length}`,
    );
  }
  const missing = expectedFeatures.filter((feature) => !hello.protocolFeatures.includes(feature));
  if (missing.length > 0) {
    problems.push(`protocolFeatures missing from the hello: ${missing.join(", ")}`);
  }
  const unexpected = hello.protocolFeatures.filter(
    (feature) => !expectedFeatures.includes(feature),
  );
  if (unexpected.length > 0) {
    problems.push(`protocolFeatures not in the launch descriptor: ${unexpected.join(", ")}`);
  }
  return problems.length > 0 ? problems.join("; ") : "no field delta found";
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
        const validated = validateAdmissionResponse(frame);
        if (!validated.ok || validated.frame.id !== admissionId) {
          warnAdmissionRejection(describeAdmissionRejection(validated, admissionId));
          // Durable record for the next reader: the warning above is a sentence, this one is data.
          // The record is a diagnostic sink only: a failing write must never skip the rejection.
          try {
            recordWorkerAdmissionRejection(frame, validated, admissionId);
          } catch {
            // Swallowed on purpose: the admission decision never depends on the diagnostic sink.
          }
          closeInvalidWorkerFrame(socket);
          rejectAttempt(new WorkerAdmissionError("invalid-handshake", false));
          return;
        }
        const accepted = validated.frame;
        if (validated.ignoredKeys.length > 0) {
          // Optional hello fields announced by a newer Gateway are ignored, never required.
          process.emitWarning(
            `worker admission response carried unknown hello fields: ${validated.ignoredKeys.join(", ")}`,
          );
        }
        if (!accepted.ok) {
          const reason = accepted.error.details.reason;
          rejectAttempt(
            new WorkerAdmissionError(
              reason,
              accepted.error.retryable === true && isRetryableWorkerCloseReason(reason),
            ),
          );
          socket.terminate();
          return;
        }
        if (!matchesAdmission(connectionOptions.connectParams, accepted.payload)) {
          const mismatch = describeAdmissionMismatch(
            connectionOptions.connectParams,
            accepted.payload,
          );
          process.emitWarning(`worker admission response mismatch: ${mismatch}`);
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
        // Only the pruned payload reaches the worker state, so unknown hello keys stay out of it.
        options.onReady(accepted.payload);
        resolve(accepted.payload);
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
