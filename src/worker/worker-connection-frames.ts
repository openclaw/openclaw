import { randomUUID } from "node:crypto";
import { toStructuredErrorObject } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { WebSocket } from "ws";
import type { ProtocolValidator } from "../../packages/gateway-protocol/src/protocol-validator.js";
import {
  type WorkerConnectParams,
  type WorkerHeartbeatParams,
  type WorkerLiveEventParams,
  WORKER_PROTOCOL_MAX_PAYLOAD_BYTES,
  type WorkerTranscriptCommitParams,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { WorkerComputerParams } from "../../packages/gateway-protocol/src/schema/worker-computer.js";
import {
  WORKER_EXEC_APPROVAL_METHOD,
  type WorkerExecApprovalParams,
} from "../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import {
  type WorkerGatewayToolInvokeParams,
  type WorkerGatewayToolCancelParams,
  type WorkerGatewayToolUpdateFrame,
  WORKER_GATEWAY_TOOL_METHODS,
  isWorkerGatewayToolFrameWithinBudget,
  validateWorkerGatewayToolUpdateFrame,
} from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import {
  type WorkerInferenceCancelParams,
  type WorkerInferenceEventFrame,
  type WorkerInferenceStartParams,
  type WorkerInferenceTerminalFrame,
  WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
  validateWorkerInferenceEventFrame,
  validateWorkerInferenceTerminalFrame,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  WORKER_MODEL_OBSERVATION_METHOD,
  WORKER_MODEL_OBSERVATION_MAX_PENDING,
  type WorkerModelObservation,
  validateWorkerModelObservationResponse,
} from "../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import { WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES,
  WORKER_TOOL_ADMISSION_METHOD,
  WORKER_TOOL_ADMISSION_CANCEL_METHOD,
  type WorkerToolAdmissionCancelParams,
  type WorkerToolAdmissionParams,
} from "../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import {
  type WorkerTurnAdmissionParams,
  WORKER_TURN_ADMISSION_METHOD,
} from "../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import {
  type WorkerTurnSteerFrame,
  type WorkerTurnSteerReceiptParams,
  type WorkerTurnSteerWithdrawFrame,
  WORKER_TURN_STEER_EVENT,
  WORKER_TURN_STEER_RECEIPT_METHOD,
  WORKER_TURN_STEER_WITHDRAW_EVENT,
  validateWorkerTurnSteerFrame,
  validateWorkerTurnSteerReceiptResponse,
  validateWorkerTurnSteerWithdrawFrame,
} from "../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import {
  validateWorkerTurnAdmissionResponseFrame,
  validateWorkerToolAdmissionResponseFrame,
  validateWorkerExecApprovalResponseFrame,
  validateWorkerGatewayToolResponseFrame,
  validateWorkerGatewayToolCancelResponseFrame,
  validateWorkerHeartbeatResponseFrame,
  validateWorkerTranscriptCommitResponseFrame,
  validateWorkerLiveEventResponseFrame,
  validateWorkerComputerResponseFrame,
  validateWorkerInferenceStartResponseFrame,
  validateWorkerInferenceCancelResponseFrame,
} from "../../packages/gateway-protocol/src/worker-response-validators.js";
import { isWorkerTranscriptFrameWithinBudget } from "../../packages/gateway-protocol/src/worker-transcript-budget.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import {
  createPendingRequestRegistry,
  type PendingRequestEntry,
} from "../shared/pending-request-registry.js";
import { WorkerConnectionInterruptedError } from "./worker-connection-contract.js";

const log = createSubsystemLogger("worker/connection");

const WORKER_REQUEST_SPECS = {
  "exec-approval": {
    method: WORKER_EXEC_APPROVAL_METHOD,
    validateResponse: validateWorkerExecApprovalResponseFrame,
  },
  "tool-admission": {
    method: WORKER_TOOL_ADMISSION_METHOD,
    validateResponse: validateWorkerToolAdmissionResponseFrame,
  },
  "tool-admission-cancel": {
    method: WORKER_TOOL_ADMISSION_CANCEL_METHOD,
    // Both cancellation methods acknowledge the same { cancelled } payload.
    validateResponse: validateWorkerGatewayToolCancelResponseFrame,
  },
  "turn-admission": {
    method: WORKER_TURN_ADMISSION_METHOD,
    validateResponse: validateWorkerTurnAdmissionResponseFrame,
  },
  "gateway-tool": {
    method: WORKER_GATEWAY_TOOL_METHODS.invoke,
    validateResponse: validateWorkerGatewayToolResponseFrame,
  },
  "gateway-tool-cancel": {
    method: WORKER_GATEWAY_TOOL_METHODS.cancel,
    validateResponse: validateWorkerGatewayToolCancelResponseFrame,
  },
  heartbeat: {
    method: "worker.heartbeat",
    validateResponse: validateWorkerHeartbeatResponseFrame,
  },
  transcript: {
    method: "worker.transcript.commit",
    validateResponse: validateWorkerTranscriptCommitResponseFrame,
  },
  "live-event": {
    method: "worker.live-event",
    validateResponse: validateWorkerLiveEventResponseFrame,
  },
  computer: {
    method: "worker.computer",
    validateResponse: validateWorkerComputerResponseFrame,
  },
  "inference-start": {
    method: "worker.inference.start",
    validateResponse: validateWorkerInferenceStartResponseFrame,
  },
  "inference-cancel": {
    method: "worker.inference.cancel",
    validateResponse: validateWorkerInferenceCancelResponseFrame,
  },
} as const;

type WorkerRequestKind = keyof typeof WORKER_REQUEST_SPECS;
type WorkerRequestParams = {
  "exec-approval": WorkerExecApprovalParams;
  "tool-admission": WorkerToolAdmissionParams;
  "tool-admission-cancel": WorkerToolAdmissionCancelParams;
  "turn-admission": WorkerTurnAdmissionParams;
  "gateway-tool": WorkerGatewayToolInvokeParams;
  "gateway-tool-cancel": WorkerGatewayToolCancelParams;
  heartbeat: WorkerHeartbeatParams;
  transcript: WorkerTranscriptCommitParams;
  "live-event": WorkerLiveEventParams;
  computer: WorkerComputerParams;
  "inference-start": WorkerInferenceStartParams;
  "inference-cancel": WorkerInferenceCancelParams;
};
type WorkerResponseFrames = {
  [
    K in WorkerRequestKind
  ]: (typeof WORKER_REQUEST_SPECS)[K]["validateResponse"] extends ProtocolValidator<infer Frame>
    ? Frame
    : never;
};
type WorkerResponseFrame = WorkerResponseFrames[WorkerRequestKind];
type PendingRequestValue = {
  kind: WorkerRequestKind;
  // Durable replay can emit its terminal as the next socket frame. Reset the
  // consumer cursor synchronously after validation, before Promise continuation.
  beforeResolve?: (frame: WorkerResponseFrame) => void;
};
type PendingRequest = PendingRequestEntry<WorkerResponseFrame, PendingRequestValue>;

type WorkerConnectionFrameDispatcherOptions = {
  connectParams: () => WorkerConnectParams;
  requestTimeoutMs: number;
  isReady: () => boolean;
  socket: () => WebSocket | undefined;
  isTerminal: () => boolean;
  terminalError: () => Error;
  interruptReadySocket: (socket: WebSocket) => void;
};

type WorkerFrameSocket = Pick<WebSocket, "readyState" | "close">;

export function closeInvalidWorkerFrame(socket: WorkerFrameSocket): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.close(1008, "invalid-frame");
  }
}

export type WorkerTurnSteeringFrame = WorkerTurnSteerFrame | WorkerTurnSteerWithdrawFrame;

export class WorkerConnectionFrameDispatcher {
  private readonly observations = new Set<string>();
  private readonly steerReceipts = new Set<string>();
  private readonly expiredToolAdmissions = new Set<string>();
  private warnedObservationLoss = false;
  private readonly pending = createPendingRequestRegistry<
    string,
    WorkerResponseFrame,
    PendingRequestValue
  >();
  private readonly gatewayToolUpdateListeners = new Set<
    (frame: WorkerGatewayToolUpdateFrame) => void
  >();
  private readonly turnSteerListeners = new Set<(frame: WorkerTurnSteeringFrame) => void>();
  // Steering can arrive before the turn opens its prompt; it reads these in order.
  private readonly turnSteerInputs: WorkerTurnSteeringFrame[] = [];
  onInferenceFrame = (_frame: WorkerInferenceEventFrame | WorkerInferenceTerminalFrame) => {};

  constructor(private readonly options: WorkerConnectionFrameDispatcherOptions) {}

  onGatewayToolUpdate(listener: (frame: WorkerGatewayToolUpdateFrame) => void): () => void {
    return registerListener(this.gatewayToolUpdateListeners, listener);
  }

  onTurnSteer(listener: (frame: WorkerTurnSteeringFrame) => void): () => void {
    const release = registerListener(this.turnSteerListeners, listener);
    for (const frame of this.turnSteerInputs.splice(0)) {
      notifyListeners(this.turnSteerListeners, frame);
    }
    return release;
  }

  dispatchReadyFrame(frame: unknown, socket: WorkerFrameSocket): void {
    if (isRecord(frame)) {
      if (frame.type === "res" && typeof frame.id === "string") {
        if (this.observations.delete(frame.id)) {
          if (!validateWorkerModelObservationResponse(frame) || !frame.ok) {
            this.warnObservationLoss();
          }
          return;
        }
        if (this.steerReceipts.delete(frame.id)) {
          if (!validateWorkerTurnSteerReceiptResponse(frame)) {
            closeInvalidWorkerFrame(socket);
          }
          return;
        }
        if (this.expiredToolAdmissions.delete(frame.id)) {
          if (!validateWorkerToolAdmissionResponseFrame(frame)) {
            closeInvalidWorkerFrame(socket);
          }
          return;
        }
        const pending = this.pending.get(frame.id);
        if (pending && this.resolvePendingFrame(frame.id, pending, frame)) {
          return;
        }
      } else if (frame.type === "event") {
        switch (frame.event) {
          case "worker.gatewayTool.update":
            if (
              validateWorkerGatewayToolUpdateFrame(frame) &&
              isWorkerGatewayToolFrameWithinBudget(frame, frame.payload.result)
            ) {
              notifyListeners(this.gatewayToolUpdateListeners, frame);
              return;
            }
            break;
          case WORKER_TURN_STEER_EVENT:
          case WORKER_TURN_STEER_WITHDRAW_EVENT:
            if (
              validateWorkerTurnSteerFrame(frame) ||
              validateWorkerTurnSteerWithdrawFrame(frame)
            ) {
              if (this.turnSteerListeners.size === 0) {
                this.turnSteerInputs.push(frame);
              } else {
                notifyListeners(this.turnSteerListeners, frame);
              }
              return;
            }
            break;
          case "worker.inference.event":
            if (
              validateWorkerInferenceEventFrame(frame) &&
              this.matchesInferenceIdentity(frame.payload)
            ) {
              notifyListeners([this.onInferenceFrame], frame);
              return;
            }
            break;
          case "worker.inference.terminal":
            if (
              validateWorkerInferenceTerminalFrame(frame) &&
              this.matchesInferenceIdentity(frame.payload)
            ) {
              notifyListeners([this.onInferenceFrame], frame);
              return;
            }
            break;
        }
      }
    }
    closeInvalidWorkerFrame(socket);
  }

  private warnObservationLoss(): void {
    if (!this.warnedObservationLoss) {
      this.warnedObservationLoss = true;
      process.emitWarning("Worker model observations could not be delivered");
    }
  }

  // Use the turn socket's FIFO ordering, but never wait for a reply or interrupt
  // the socket on a missing reply. Keep at most eight IDs until ACK or disconnect.
  sendModelObservation(observation: WorkerModelObservation): void {
    const socket = this.options.isReady() ? this.options.socket() : undefined;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      this.observations.size >= WORKER_MODEL_OBSERVATION_MAX_PENDING
    ) {
      this.warnObservationLoss();
      return;
    }
    const id = randomUUID();
    const frame = { type: "req", id, method: WORKER_MODEL_OBSERVATION_METHOD, params: observation };
    this.observations.add(id);
    const failed = () => {
      if (this.observations.delete(id)) {
        this.warnObservationLoss();
      }
    };
    try {
      socket.send(JSON.stringify(frame), (error) => {
        if (error) {
          failed();
        }
      });
    } catch {
      failed();
    }
  }

  // Same FIFO, fire-and-forget delivery as model observations: a lost receipt leaves the
  // input to its committed row or the run's terminal on the Gateway.
  sendTurnSteerReceipt(receipt: WorkerTurnSteerReceiptParams): void {
    const socket = this.options.isReady() ? this.options.socket() : undefined;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const id = randomUUID();
    const frame = { type: "req", id, method: WORKER_TURN_STEER_RECEIPT_METHOD, params: receipt };
    this.steerReceipts.add(id);
    try {
      socket.send(JSON.stringify(frame), (error) => {
        if (error) {
          this.steerReceipts.delete(id);
        }
      });
    } catch {
      // The socket is closing; the Gateway settles this input without the receipt.
      this.steerReceipts.delete(id);
    }
  }

  rejectPending(error: Error): void {
    if (this.observations.size > 0) {
      this.observations.clear();
      this.warnObservationLoss();
    }
    this.expiredToolAdmissions.clear();
    this.steerReceipts.clear();
    this.pending.rejectAll(error);
  }

  private matchesInferenceIdentity(payload: { runEpoch: number; sessionId: string }): boolean {
    const admission = this.options.connectParams().admission;
    return payload.runEpoch === admission.ownerEpoch && payload.sessionId === admission.sessionId;
  }

  request<K extends WorkerRequestKind>(
    kind: K,
    params: WorkerRequestParams[K],
    beforeResolve?: (frame: WorkerResponseFrames[K]) => void,
    timeoutMs?: number,
    onWritten?: () => void,
    admissionSignal?: AbortSignal,
  ): Promise<WorkerResponseFrames[K]> {
    const id = randomUUID();
    const spec = WORKER_REQUEST_SPECS[kind];
    const frame = { type: "req", id, method: spec.method, params };
    if (
      kind === "transcript" &&
      !isWorkerTranscriptFrameWithinBudget({
        type: "req",
        id,
        method: "worker.transcript.commit",
        // SAFETY: The generic request kind selects its matching WorkerRequestParams member.
        params: params as WorkerTranscriptCommitParams,
      })
    ) {
      return Promise.reject(new Error("worker transcript exceeds the protocol payload limit"));
    }
    const ready = this.options.isReady();
    const readySocket = ready ? this.options.socket() : undefined;
    if (!ready || !readySocket || readySocket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        this.options.isTerminal()
          ? this.options.terminalError()
          : new WorkerConnectionInterruptedError("worker connection is not ready"),
      );
    }
    let sent = false;
    let encoded: string;
    try {
      encoded = JSON.stringify(frame);
    } catch (error) {
      return Promise.reject(toStructuredErrorObject(error));
    }
    const payloadLimit =
      kind === "inference-start" || kind === "transcript" || kind === "turn-admission"
        ? WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES
        : kind === "tool-admission"
          ? WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES
          : WORKER_PROTOCOL_MAX_PAYLOAD_BYTES;
    if (Buffer.byteLength(encoded, "utf8") > payloadLimit) {
      return Promise.reject(new Error("worker request exceeds the protocol payload limit"));
    }
    const cancelSignal = kind === "tool-admission" ? admissionSignal : undefined;
    if (cancelSignal?.aborted) {
      return Promise.reject(new WorkerConnectionInterruptedError(`worker ${kind} request aborted`));
    }
    let cancelSettlementTimer: ReturnType<typeof setTimeout> | undefined;
    // Keep the original request pending until its terminal response. A late allow
    // must still correlate, even though the cancelled caller has stopped waiting.
    const cancel = () => {
      if (this.options.socket() === readySocket && readySocket.readyState === WebSocket.OPEN) {
        void this.request("tool-admission-cancel", { requestId: id }).catch(() => {
          // Socket loss settles the original request. Never replay cancellation.
        });
        // Bound slot retention if the Gateway fails to send a terminal reply to a cancelled call.
        cancelSettlementTimer = setTimeout(() => {
          this.options.interruptReadySocket(readySocket);
        }, this.options.requestTimeoutMs);
        cancelSettlementTimer.unref();
      }
    };
    const pending = this.pending.add(id, {
      dispose: cancelSignal
        ? () => {
            clearTimeout(cancelSettlementTimer);
            cancelSignal.removeEventListener("abort", cancel);
          }
        : undefined,
      value: {
        kind,
        beforeResolve: beforeResolve
          ? (response) => beforeResolve(response as WorkerResponseFrames[K])
          : undefined,
      },
      timeoutMs: timeoutMs ?? this.options.requestTimeoutMs,
      timeoutError: () => new WorkerConnectionInterruptedError(`worker ${kind} response timed out`),
      onTimeout: () => {
        // A policy can outlast the default RPC timeout and still own its Gateway
        // slot. Consume one late reply. Keep explicit transport deadlines fatal.
        if (
          kind === "tool-admission" &&
          timeoutMs === undefined &&
          sent &&
          this.expiredToolAdmissions.size < WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS
        ) {
          this.expiredToolAdmissions.add(id);
          return;
        }
        this.options.interruptReadySocket(readySocket);
      },
    });
    if (!pending) {
      return Promise.reject(new Error("worker request id collision"));
    }
    cancelSignal?.addEventListener("abort", cancel, { once: true });
    try {
      if (kind === "inference-start" && log.isEnabled("debug")) {
        log.debug("worker inference send", {
          runId: this.options.connectParams().admission.runId,
          requestId: id,
          bufferedBytes: readySocket.bufferedAmount,
        });
      }
      readySocket.send(encoded, (error) => {
        if (kind === "inference-start" && log.isEnabled("debug")) {
          log.debug("worker inference write complete", {
            runId: this.options.connectParams().admission.runId,
            requestId: id,
            ok: !error,
            bufferedBytes: readySocket.bufferedAmount,
          });
        }
        if (!error) {
          sent = true;
          onWritten?.();
          return;
        }
        const failed = this.pending.take(id, pending);
        if (!failed) {
          return;
        }
        failed.reject(new WorkerConnectionInterruptedError(error.message));
        this.options.interruptReadySocket(readySocket);
      });
    } catch (error) {
      this.pending
        .take(id, pending)
        ?.reject(new WorkerConnectionInterruptedError(toStructuredErrorObject(error).message));
      this.options.interruptReadySocket(readySocket);
    }
    return pending.promise as Promise<WorkerResponseFrames[K]>;
  }

  private resolvePendingFrame(id: string, pending: PendingRequest, frame: unknown): boolean {
    const spec = WORKER_REQUEST_SPECS[pending.value.kind];
    if (!spec.validateResponse(frame)) {
      return false;
    }
    if (
      (pending.value.kind === "gateway-tool" || pending.value.kind === "gateway-tool-cancel") &&
      !isWorkerGatewayToolFrameWithinBudget(
        frame,
        WORKER_REQUEST_SPECS["gateway-tool"].validateResponse(frame) && frame.ok
          ? frame.payload
          : undefined,
      )
    ) {
      return false;
    }
    const completed = this.pending.take(id, pending);
    if (!completed) {
      return false;
    }
    try {
      completed.value.beforeResolve?.(frame);
    } catch (error) {
      completed.reject(toStructuredErrorObject(error));
      return true;
    }
    if (completed.value.kind === "turn-admission" && log.isEnabled("debug")) {
      log.debug("worker turn admission response received", {
        runId: this.options.connectParams().admission.runId,
        requestId: id,
        ok: frame.ok,
      });
    }
    completed.resolve(frame);
    return true;
  }
}
