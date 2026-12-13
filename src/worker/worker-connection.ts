import { toStructuredErrorObject } from "@openclaw/normalization-core/error-coercion";
import pLimit from "p-limit";
import { WebSocket } from "ws";
import { DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS } from "../../packages/gateway-client/src/timeouts.js";
import type {
  WorkerHelloOk,
  WorkerProtocolCloseReason,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_GITHUB_REFRESH_PROTOCOL_FEATURE } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type {
  WorkerComputerParams,
  WorkerComputerResponseFrame,
} from "../../packages/gateway-protocol/src/schema/worker-computer.js";
import {
  WORKER_EXEC_APPROVAL_PROTOCOL_FEATURE,
  type WorkerExecApprovalParams,
  type WorkerExecApprovalResponseFrame,
} from "../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import type {
  WorkerGatewayToolInvokeParams,
  WorkerGatewayToolCancelParams,
  WorkerGatewayToolResult,
  WorkerGatewayToolResponseFrame,
  WorkerGatewayToolCancelResponseFrame,
} from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
  WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
  type WorkerToolAdmissionParams,
  type WorkerToolAdmissionResponseFrame,
} from "../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { computeBackoff, sleepWithAbort, type BackoffPolicy } from "../infra/backoff.js";
import { DEFAULT_EXEC_APPROVAL_TIMEOUT_MS } from "../infra/exec-approvals-core.js";
import { WORKER_TOOL_ADMISSION_TIMEOUT_MS } from "../infra/plugin-approvals.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import { createPendingPromiseTracker } from "../shared/pending-promises.js";
import {
  connectWorkerConnectionAttempt,
  isRetryableWorkerCloseReason,
} from "./worker-connection-admission.js";
import {
  WORKER_ADMISSION_DEADLINE_MS,
  WorkerAdmissionDeadlineExceededError,
  WorkerAdmissionError,
  WorkerConnectionInterruptedError,
  WorkerConnectionStoppedError,
  WorkerFencedError,
  formatWorkerConnectionFailure,
  isFencedCloseReason,
  resolvePositiveTimeout,
  type WorkerConnectionExit,
  type WorkerConnectionOptions,
  type WorkerConnectionState,
  type WorkerFencedReason,
} from "./worker-connection-contract.js";
import { WorkerConnectionEndpointError } from "./worker-connection-endpoint.js";
import { WorkerConnectionFrameDispatcher } from "./worker-connection-frames.js";

export { WorkerConnectionInterruptedError } from "./worker-connection-contract.js";
export type { WorkerConnectionState } from "./worker-connection-contract.js";

const DEFAULT_RECONNECT_BACKOFF: BackoffPolicy = {
  initialMs: 250,
  maxMs: 30_000,
  factor: 2,
  jitter: 0.1,
};

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class WorkerConnection {
  readonly rpc: Pick<
    WorkerConnectionFrameDispatcher,
    "request" | "onInferenceFrame" | "sendModelObservation" | "sendTurnSteerReceipt"
  >;
  private stateValue: WorkerConnectionState = { kind: "idle" };
  private readiness: Deferred<WorkerHelloOk> | undefined;
  private readonly readyListeners = new Set<(hello: WorkerHelloOk) => void>();
  private readonly stateListeners = new Set<(state: WorkerConnectionState) => void>();
  private readonly frames: WorkerConnectionFrameDispatcher;
  private readonly gatewayToolSlots = pLimit(WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS);
  private readonly toolAdmissionSlots = pLimit(WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS);
  private readonly reconnectAbort = new AbortController();
  private readonly exit = createDeferredCore<WorkerConnectionExit>();
  private generation = 0;
  private socket: WebSocket | undefined;
  private startPromise: Promise<WorkerHelloOk> | undefined;
  private reconnectPromise: Promise<void> | undefined;
  private retryWindow: { startedAt: number; attempt: number; lastFailure?: Error } | undefined;
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly heartbeatWork = new Set<Promise<void>>();
  private readonly trackHeartbeat = createPendingPromiseTracker(this.heartbeatWork);
  private readonly admissionTimeoutMs: number;
  private readonly admissionDeadlineMs: number;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: WorkerConnectionOptions) {
    this.admissionTimeoutMs = resolvePositiveTimeout(
      options.admissionTimeoutMs,
      DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
    );
    this.admissionDeadlineMs = resolvePositiveTimeout(
      options.admissionDeadlineMs,
      WORKER_ADMISSION_DEADLINE_MS,
    );
    this.requestTimeoutMs = resolvePositiveTimeout(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.frames = new WorkerConnectionFrameDispatcher({
      connectParams: () => this.options.connectParams,
      requestTimeoutMs: this.requestTimeoutMs,
      isReady: () => this.stateValue.kind === "ready",
      socket: () => this.socket,
      isTerminal: () => this.isTerminal(),
      terminalError: () => this.terminalError(),
      interruptReadySocket: (socket) => this.interruptReadySocket(socket),
    });
    this.rpc = this.frames;
  }

  get state(): WorkerConnectionState {
    return this.stateValue;
  }

  start(): Promise<WorkerHelloOk> {
    if (this.stateValue.kind === "ready") {
      return Promise.resolve(this.stateValue.hello);
    }
    if (this.isTerminal()) {
      return Promise.reject(this.terminalError());
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.connectUntilReady();
    return this.startPromise;
  }

  waitForExit(): Promise<WorkerConnectionExit> {
    return this.exit.promise;
  }

  waitForReady(): Promise<WorkerHelloOk> {
    if (this.stateValue.kind === "ready" && this.socket?.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.stateValue.hello);
    }
    if (this.isTerminal()) {
      return Promise.reject(this.terminalError());
    }
    return (this.readiness ??= createDeferredCore<WorkerHelloOk>()).promise;
  }

  onReady(listener: (hello: WorkerHelloOk) => void): () => void {
    return registerListener(this.readyListeners, listener);
  }

  onStateChange(listener: (state: WorkerConnectionState) => void): () => void {
    return registerListener(this.stateListeners, listener);
  }

  onTerminalError(listener: (error: Error) => void): () => void {
    return this.onStateChange((state) => {
      if (this.isTerminal(state)) {
        listener(this.terminalError(state));
      }
    });
  }

  async stop(): Promise<void> {
    this.finishTerminal({ kind: "stopped" });
    // Fence first, then settle callback writes before the runtime removes its state.
    await Promise.allSettled(this.heartbeatWork);
  }

  fence(reason: WorkerFencedReason): void {
    this.finishTerminal({ kind: "fenced", reason });
  }

  /** Steering input for the connection's active turn; the caller filters by run identity. */
  onTurnSteer(listener: Parameters<WorkerConnectionFrameDispatcher["onTurnSteer"]>[0]): () => void {
    return this.frames.onTurnSteer(listener);
  }

  async invokeGatewayTool(
    params: WorkerGatewayToolInvokeParams,
    options: {
      replay?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
      onUpdate?: (result: WorkerGatewayToolResult) => void;
    } = {},
  ): Promise<WorkerGatewayToolResponseFrame> {
    let sequence = 0;
    const remove = this.frames.onGatewayToolUpdate(({ payload }) => {
      if (
        payload.generation === params.generation &&
        payload.toolCallId === params.toolCallId &&
        payload.seq > sequence
      ) {
        sequence = payload.seq;
        options.onUpdate?.(payload.result);
      }
    });
    const request = () =>
      this.gatewayToolSlots(() => {
        options.signal?.throwIfAborted();
        return this.frames.request(
          "gateway-tool",
          params,
          undefined,
          Math.max(this.requestTimeoutMs, options.timeoutMs ?? 0),
        );
      });
    try {
      return await (options.replay
        ? this.requestReplayableOperation(request, options.signal)
        : racePromiseWithAbortSignal(request(), options.signal));
    } finally {
      remove();
    }
  }

  cancelGatewayTool(
    params: WorkerGatewayToolCancelParams,
  ): Promise<WorkerGatewayToolCancelResponseFrame> {
    return this.requestReplayableOperation(() =>
      this.frames.request("gateway-tool-cancel", params),
    );
  }

  requestComputer(params: WorkerComputerParams): Promise<WorkerComputerResponseFrame> {
    // Desktop input is not a durable session operation. A lost response cannot
    // automatically replay clicks or typing on a reconnected transport.
    return this.frames.request("computer", params, undefined, params.timeoutMs);
  }

  private captureFeatureAuthority(feature: string, operation: string): () => void {
    const readyState = this.stateValue;
    const socket = this.socket;
    const assertCurrent = () => {
      if (
        readyState.kind !== "ready" ||
        this.stateValue !== readyState ||
        this.socket !== socket ||
        socket?.readyState !== WebSocket.OPEN ||
        !readyState.hello.protocolFeatures.includes(feature)
      ) {
        throw new WorkerConnectionInterruptedError(
          `Worker ${operation} lost Gateway admission. Reconnect to an updated Gateway and retry.`,
        );
      }
    };
    assertCurrent();
    return assertCurrent;
  }

  captureExecApprovalAuthority(): () => void {
    return this.captureFeatureAuthority(WORKER_EXEC_APPROVAL_PROTOCOL_FEATURE, "exec approval");
  }

  requestExecApproval(params: WorkerExecApprovalParams): Promise<WorkerExecApprovalResponseFrame> {
    // Decisions never replay across connection replacement; the caller must start a new exec.
    this.captureExecApprovalAuthority()();
    return this.frames.request(
      "exec-approval",
      params,
      undefined,
      Math.max(this.requestTimeoutMs, DEFAULT_EXEC_APPROVAL_TIMEOUT_MS + 10_000),
    );
  }

  captureToolAdmissionAuthority(): () => void {
    return this.captureFeatureAuthority(WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE, "tool admission");
  }

  admitToolCall(
    params: WorkerToolAdmissionParams,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkerToolAdmissionResponseFrame> {
    // Tool admission is non-replayable across connection replacement to avoid duplicate hooks.
    const assertAuthority = this.captureToolAdmissionAuthority();
    const interactive =
      this.stateValue.kind === "ready" &&
      this.stateValue.hello.admitToolCallsInteractive === true &&
      this.stateValue.hello.protocolFeatures.includes(
        WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
      );
    return racePromiseWithAbortSignal(
      this.toolAdmissionSlots(() => {
        options.signal?.throwIfAborted();
        assertAuthority();
        return interactive
          ? this.frames.request(
              "tool-admission",
              params,
              undefined,
              // The Gateway ends just this operation. Leave a transport window for its reply.
              WORKER_TOOL_ADMISSION_TIMEOUT_MS + this.requestTimeoutMs,
              undefined,
              options.signal,
            )
          : this.frames.request("tool-admission", params);
      }),
      options.signal,
    );
  }

  private async requestReplayableOperation<T>(
    request: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await racePromiseWithAbortSignal(request(), signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof WorkerConnectionInterruptedError) || this.isTerminal()) {
          throw error;
        }
        // Only tools whose owner retains settlement may replay a lost response.
        // Reuse the call identity so reconnect cannot elect another operation.
        await racePromiseWithAbortSignal(this.waitForReady(), signal);
      }
    }
  }

  private async connectUntilReady(): Promise<WorkerHelloOk> {
    const retry = (this.retryWindow ??= { startedAt: performance.now(), attempt: 0 });
    while (!this.isTerminal()) {
      let remainingMs = this.admissionDeadlineMs - (performance.now() - retry.startedAt);
      if (remainingMs <= 0) {
        throw this.failAdmissionDeadline(retry.attempt, retry.lastFailure);
      }
      if (retry.attempt > 0) {
        this.transition({ kind: "reconnecting", attempt: retry.attempt });
        try {
          await sleepWithAbort(
            Math.min(
              computeBackoff(
                this.options.reconnectBackoff ?? DEFAULT_RECONNECT_BACKOFF,
                retry.attempt,
              ),
              remainingMs,
            ),
            this.reconnectAbort.signal,
          );
        } catch (error) {
          throw this.isTerminal() ? this.terminalError() : toStructuredErrorObject(error);
        }
        remainingMs = this.admissionDeadlineMs - (performance.now() - retry.startedAt);
        if (remainingMs <= 0) {
          throw this.failAdmissionDeadline(retry.attempt, retry.lastFailure);
        }
      }
      try {
        const hello = await this.connectOnce(
          retry.attempt,
          Math.min(this.admissionTimeoutMs, remainingMs),
        );
        this.reportConnectionFailure(undefined);
        if (this.isTerminal()) {
          throw this.terminalError();
        }
        return hello;
      } catch (error) {
        if (this.isTerminal()) {
          throw this.terminalError();
        }
        retry.lastFailure = toStructuredErrorObject(error);
        this.reportConnectionFailure(
          new Error(formatWorkerConnectionFailure(this.options, retry.lastFailure)),
        );
        if (error instanceof WorkerAdmissionError) {
          if (error.retryable) {
            retry.attempt += 1;
            continue;
          }
          this.finishTerminal(
            isFencedCloseReason(error.reason)
              ? { kind: "fenced", reason: error.reason }
              : { kind: "failed", error },
          );
          throw error;
        }
        if (error instanceof WorkerConnectionEndpointError) {
          this.finishTerminal({ kind: "failed", error });
          throw error;
        }
        retry.attempt += 1;
      }
    }
    throw this.terminalError();
  }

  private connectOnce(attempt: number, attemptTimeoutMs: number): Promise<WorkerHelloOk> {
    const generation = ++this.generation;
    this.transition({ kind: "connecting", attempt });
    return connectWorkerConnectionAttempt({
      attemptTimeoutMs,
      connectionOptions: this.options,
      isCurrentGeneration: () => generation === this.generation,
      isTerminal: () => this.isTerminal(),
      onSocket: (socket) => {
        this.socket = socket;
      },
      onAdmitting: () => {
        this.transition({ kind: "admitting", attempt });
      },
      onReady: (hello) => {
        // Arm before notifying owners so a synchronous stop cancels the heartbeat.
        this.startHeartbeat(hello.policy.heartbeatIntervalMs);
        this.transition({ kind: "ready", hello });
        this.readiness?.resolve(hello);
        this.readiness = undefined;
        notifyListeners(this.readyListeners, hello);
      },
      onReadyFrame: (frame, socket) => {
        this.frames.dispatchReadyFrame(frame, socket);
      },
      onSocketClosed: () => {
        this.stopHeartbeat();
        this.socket = undefined;
        const interrupted = new WorkerConnectionInterruptedError();
        this.frames.rejectPending(interrupted);
      },
      onReadyClose: (reason) => this.handleReadyClose(reason),
    });
  }

  private handleReadyClose(reason: WorkerProtocolCloseReason | undefined): void {
    if (this.isTerminal()) {
      return;
    }
    if (reason && isFencedCloseReason(reason)) {
      this.finishTerminal({ kind: "fenced", reason });
      return;
    }
    if (reason && !isRetryableWorkerCloseReason(reason)) {
      this.finishTerminal({ kind: "failed", error: new WorkerAdmissionError(reason, false) });
      return;
    }
    if (!this.reconnectPromise) {
      const retry = (this.retryWindow ??= { startedAt: performance.now(), attempt: 0 });
      retry.attempt += 1;
      retry.lastFailure = new WorkerConnectionInterruptedError();
      this.reconnectPromise = this.reconnectAfterClose();
    }
  }

  private async reconnectAfterClose(): Promise<void> {
    try {
      await this.connectUntilReady();
    } catch (error) {
      if (!this.isTerminal()) {
        this.finishTerminal({ kind: "failed", error: toStructuredErrorObject(error) });
      }
    } finally {
      this.reconnectPromise = undefined;
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = undefined;
      // Reconnect can start a newer heartbeat while an older callback still settles writes.
      void this.trackHeartbeat(this.sendHeartbeat());
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private async sendHeartbeat(): Promise<void> {
    if (this.stateValue.kind !== "ready") {
      return;
    }
    const intervalMs = this.stateValue.hello.policy.heartbeatIntervalMs;
    const generation = this.generation;
    try {
      const response = await this.frames.request("heartbeat", {
        ...(this.stateValue.hello.protocolFeatures.includes(WORKER_GITHUB_REFRESH_PROTOCOL_FEATURE)
          ? this.options.heartbeatParams?.()
          : {}),
        sentAtMs: Date.now(),
        status: "ready",
      });
      if (response.ok) {
        if (response.payload.ownerEpoch !== this.options.connectParams.admission.ownerEpoch) {
          // Fenced: state is now terminal, so the trailing kind==="ready" guard skips re-arming.
          this.finishTerminal({ kind: "fenced", reason: "owner-epoch-mismatch" });
        } else if (generation === this.generation && this.stateValue.kind === "ready") {
          // A hello alone does not establish a stable transport. The current
          // Gateway's heartbeat response clears the retry streak and budget.
          this.retryWindow = undefined;
          const assertCurrent = () => {
            if (generation !== this.generation || this.stateValue.kind !== "ready") {
              throw new WorkerConnectionInterruptedError();
            }
          };
          await this.options.onHeartbeat?.(response.payload, assertCurrent);
          assertCurrent();
        }
      } else if (isFencedCloseReason(response.error.details.reason)) {
        this.finishTerminal({ kind: "fenced", reason: response.error.details.reason });
        return;
      } else {
        this.finishTerminal({
          kind: "failed",
          error: new Error(`worker heartbeat rejected: ${response.error.details.reason}`),
        });
        return;
      }
    } catch (error) {
      if (!(error instanceof WorkerConnectionInterruptedError) && !this.isTerminal()) {
        this.finishTerminal({ kind: "failed", error: toStructuredErrorObject(error) });
        return;
      }
    }
    if (this.stateValue.kind === "ready") {
      this.startHeartbeat(intervalMs);
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private interruptReadySocket(socket: WebSocket): void {
    if (this.socket === socket && this.stateValue.kind === "ready") {
      this.transition({ kind: "reconnecting", attempt: 0 });
    }
    socket.terminate();
  }

  private transition(state: WorkerConnectionState): void {
    this.stateValue = state;
    notifyListeners(this.stateListeners, state);
  }

  private reportConnectionFailure(error: Error | undefined): void {
    try {
      this.options.onConnectionFailure?.(error);
    } catch {
      // Diagnostics must never change connection retry or admission behavior.
    }
  }

  private finishTerminal(state: WorkerConnectionExit): void {
    if (this.stateValue.kind === "stopped" || (state.kind !== "stopped" && this.isTerminal())) {
      return;
    }
    const error = this.terminalError(state);
    const socket = this.socket;
    this.socket = undefined;
    // Fence ownership before listeners or socket cleanup can reenter. The first exit stays final.
    this.exit.resolve(state);
    this.transition(state);
    // Clearing the live set also ends readiness delivery if one of its observers stopped us.
    this.readyListeners.clear();
    this.reconnectAbort.abort(error);
    this.stopHeartbeat();
    this.frames.rejectPending(error);
    this.readiness?.reject(error);
    this.readiness = undefined;
    const code = state.kind === "stopped" ? 1000 : 1008;
    const reason =
      state.kind === "fenced"
        ? state.reason
        : state.kind === "stopped"
          ? "worker stopped"
          : "invalid-frame";
    socket?.close(code, reason);
  }

  private failAdmissionDeadline(attempts: number, lastFailure: Error | undefined): Error {
    if (this.isTerminal()) {
      return this.terminalError();
    }
    const error = new WorkerAdmissionDeadlineExceededError(
      formatWorkerConnectionFailure(
        this.options,
        lastFailure ?? "no connection attempt completed",
        attempts,
      ),
    );
    this.reportConnectionFailure(error);
    this.finishTerminal({ kind: "failed", error });
    return error;
  }

  isTerminal(state: WorkerConnectionState = this.stateValue): boolean {
    return state.kind === "failed" || state.kind === "fenced" || state.kind === "stopped";
  }

  private terminalError(state: WorkerConnectionState = this.stateValue): Error {
    if (state.kind === "failed") {
      return state.error;
    }
    if (state.kind === "fenced") {
      return new WorkerFencedError(state.reason);
    }
    if (state.kind === "stopped") {
      return new WorkerConnectionStoppedError();
    }
    return new WorkerConnectionInterruptedError("worker connection terminated");
  }
}

export function createWorkerConnection(options: WorkerConnectionOptions): WorkerConnection {
  return new WorkerConnection(options);
}
