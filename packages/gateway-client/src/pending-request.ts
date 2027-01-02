import type { ResponseFrame } from "@openclaw/gateway-protocol";
import { MAX_PREAUTH_PAYLOAD_BYTES } from "@openclaw/gateway-protocol/frame-guards";
import {
  GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS,
  isGatewayRestartUnavailableError,
  isGatewaySuspendUnavailableError,
} from "@openclaw/gateway-protocol/restart-unavailable";
import {
  GATEWAY_STARTUP_RETRY_AFTER_MS,
  isRetryableGatewayStartupUnavailableError,
} from "@openclaw/gateway-protocol/startup-unavailable";
import { toStringifiedError } from "@openclaw/normalization-core/stringified-error";
import type { GatewayProtocolClientOptions } from "./protocol-client-contract.js";
import {
  GatewayPayloadLimitError,
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
  retainGatewayResponsePayload,
  type GatewayProtocolRequestOptions,
} from "./protocol-request.js";
import { resolveSafeTimeoutDelayMs } from "./timeouts.js";

export type GatewayProtocolRequestTiming = {
  id: string;
  method: string;
  ok: boolean;
  durationMs: number;
  startedAtMs: number;
  endedAtMs: number;
  errorCode?: string;
};

/** Client span for one request, ended with that request's settlement timing. */
export type GatewayRequestTrace = {
  traceparent: string;
  end: (timing: GatewayProtocolRequestTiming) => void;
};

export type GatewayPendingRequestOptions = GatewayProtocolRequestOptions & {
  onDispatch?: (id: string, expire: (timeoutMs: number) => void) => void;
  onHistoryWindow?: (
    expire: (timeoutMs: number) => void,
    setLimit: (timeoutMs: number) => void,
  ) => void;
};

type GatewayPendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  expectFinal: boolean;
  acceptedNotified?: boolean;
  onAccepted?: (payload: unknown) => void;
  cleanup?: () => void;
  unbounded: boolean;
  method: string;
  startedAtMs: number;
  trace?: GatewayRequestTrace;
  resend?: () => void;
  retryStartup?: (retryAfterMs?: number) => void;
  prepareRetry: () => boolean;
  waitingForResume?: boolean;
  afterHello?: () => void;
  onHello?: (at: number) => void;
  expireIfDue?: (now: number) => boolean;
};

type GatewayPendingRequestsOptions = Pick<
  GatewayProtocolClientOptions<unknown>,
  | "createRequestId"
  | "createRequestError"
  | "createRequestTimeoutError"
  | "createRequestAbortError"
  | "requestTimeoutMs"
  | "nowMs"
  | "onRequestTiming"
  | "traceRequest"
  | "onCallbackError"
>;

export class GatewayPendingRequests {
  settleCursor?: (error?: GatewayProtocolRequestError) => void;
  helloAt?: number;
  maxPayloadBytes: number | undefined = MAX_PREAUTH_PAYLOAD_BYTES;
  #pending = new Map<string, GatewayPendingRequest>();
  #requestSequence = 0;
  #bootstrapPause:
    | {
        timer?: ReturnType<typeof setTimeout>;
        probe?: { pending: GatewayPendingRequest; revision: number };
        retryAtMs: number;
        revision: number;
        announced: boolean;
      }
    | undefined;

  constructor(private readonly opts: GatewayPendingRequestsOptions) {}

  nowMs(): number {
    return this.opts.nowMs?.() ?? Date.now();
  }

  deadlineNow = () => this.opts.nowMs?.() ?? performance.now();

  receiveHello(frame: ResponseFrame, at: number) {
    if (frame.ok && this.#pending.get(frame.id)?.method === "connect") {
      this.helloAt = at;
      const pending = this.#pending;
      this.settleCursor?.();
      pending.forEach((request) => request.onHello?.(at));
    }
  }

  setSuspensionPhase(phase: unknown): void {
    if (phase === "accepting") {
      this.resumeBootstrapRequests();
    } else if (phase === "preparing" || phase === "draining" || phase === "prepared") {
      this.pauseBootstrapRequests(undefined, true);
    }
  }

  private pauseBootstrapRequests(
    retryAfterMs = GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS,
    announced = false,
  ): void {
    const nowMs = this.nowMs();
    const delayMs = resolveSafeTimeoutDelayMs(
      Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS,
    );
    const pause = (this.#bootstrapPause ??= { retryAtMs: nowMs, revision: 0, announced });
    pause.announced ||= announced;
    pause.revision += 1;
    pause.retryAtMs = Math.max(pause.retryAtMs, nowMs + delayMs);
    clearTimeout(pause.timer);
    pause.timer = undefined;
    if (pause.announced) {
      return;
    }
    pause.timer = setTimeout(
      () => {
        pause.timer = undefined;
        this.drainBootstrapRequests();
      },
      resolveSafeTimeoutDelayMs(pause.retryAtMs - nowMs),
    );
    pause.timer.unref?.();
  }

  private resumeBootstrapRequests(): void {
    clearTimeout(this.#bootstrapPause?.timer);
    this.#bootstrapPause = undefined;
    this.drainBootstrapRequests();
  }

  private drainBootstrapRequests(): void {
    for (const pending of this.#pending.values()) {
      if (pending.waitingForResume) {
        pending.resend?.();
      }
    }
  }

  get hasPending(): boolean {
    return this.#pending.size > 0;
  }

  has(id: string): boolean {
    return this.#pending.has(id);
  }

  get hasUnboundedPending(): boolean {
    for (const pending of this.#pending.values()) {
      if (pending.unbounded) {
        return true;
      }
    }
    return false;
  }

  releaseHeldRequests(isCurrent: () => boolean): void {
    for (const pending of this.#pending.values()) {
      if (!isCurrent()) {
        return;
      }
      const send = pending.afterHello;
      pending.afterHello = undefined;
      send?.();
    }
  }

  request<T>(
    sender: { send: (data: string) => void },
    method: string,
    params?: unknown,
    options?: GatewayPendingRequestOptions,
    deferUntilHello: boolean | "cursor" = false,
  ): Promise<T> {
    let id: string;
    try {
      this.#requestSequence += 1;
      id = `${this.#requestSequence}:${this.opts.createRequestId()}`;
    } catch (error) {
      return Promise.reject(toStringifiedError(error));
    }
    const { signal, timeoutMs: requestedTimeoutMs = this.opts.requestTimeoutMs } = options ?? {};
    const requestMs =
      typeof requestedTimeoutMs === "number" && Number.isFinite(requestedTimeoutMs)
        ? resolveSafeTimeoutDelayMs(requestedTimeoutMs, { minMs: 0 })
        : undefined;
    return new Promise<T>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let startupRetry: ReturnType<typeof setTimeout> | undefined;
      let startupRetryDelayMs = 0;
      let inFlight = false;
      const pending: GatewayPendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        expectFinal: options?.expectFinal === true,
        onAccepted: options?.onAccepted,
        unbounded: true,
        method,
        startedAtMs: this.nowMs(),
        prepareRetry: () => {
          inFlight = false;
          if (signal?.aborted) {
            onAbort();
            return false;
          }
          return true;
        },
      };
      const isPending = () => this.#pending.get(id) === pending;
      const cleanup = () => {
        clearTimeout(startupRetry);
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        if (this.#bootstrapPause?.probe?.pending === pending) {
          this.#bootstrapPause.probe = undefined;
          this.drainBootstrapRequests();
        }
      };
      const retire = (errorCode: string): boolean => {
        if (!isPending()) {
          return false;
        }
        this.#pending.delete(id);
        cleanup();
        this.#finishTiming(id, pending, false, errorCode);
        return true;
      };
      const rejectAbort = () =>
        reject(
          this.opts.createRequestAbortError?.(method) ??
            new Error(`gateway request aborted for ${method}`),
        );
      const onAbort = () => {
        if (options?.retainSentResultOnAbort && inFlight) {
          return;
        }
        if (!retire("CLIENT_ABORTED")) {
          return;
        }
        rejectAbort();
      };
      if (signal?.aborted) {
        rejectAbort();
        return;
      }
      pending.cleanup = cleanup;
      let deadline: number | undefined;
      const onHistoryWindow = options?.onHistoryWindow;
      const mode =
        requestMs === undefined
          ? options?.initialHistoryResponseWindow
          : (onHistoryWindow ?? options?.initialHistoryResponseWindow);
      const cursorWindow = deferUntilHello === "cursor" && mode !== false;
      const split = cursorWindow || (mode !== undefined && typeof mode !== "boolean");
      const expire = (budget: number) => {
        if (!retire("CLIENT_TIMEOUT")) {
          return false;
        }
        const requestSent = inFlight;
        reject(
          this.opts.createRequestTimeoutError?.(method, budget, requestSent) ??
            new GatewayProtocolRequestTimeoutError({ method, timeoutMs: budget, requestSent }),
        );
        return true;
      };
      const armTimeout = (timeoutMs?: number, start = this.deadlineNow(), notify = true) => {
        clearTimeout(timeout);
        pending.unbounded = timeoutMs === undefined;
        if (pending.expireIfDue?.(start)) {
          deadline = undefined;
          return;
        }
        deadline = timeoutMs === undefined ? undefined : start + timeoutMs;
        if (timeoutMs !== undefined) {
          pending.expireIfDue = split
            ? (at) => at >= (deadline ?? Infinity) && expire(timeoutMs)
            : undefined;
          timeout = setTimeout(
            () => expire(timeoutMs),
            Math.ceil(start + timeoutMs - this.deadlineNow()),
          );
          timeout.unref?.();
        }
        if (notify && onHistoryWindow) {
          this.#invoke("deadline", () =>
            onHistoryWindow(
              expire,
              (ms) => isPending() && armTimeout(resolveSafeTimeoutDelayMs(ms), start, false),
            ),
          );
        }
      };
      if (deferUntilHello === "cursor") {
        this.settleCursor = (error) => {
          this.settleCursor = undefined;
          if (error) {
            if (retire(error.code)) {
              reject(error);
            }
          } else if (isPending() && cursorWindow) {
            armTimeout(requestMs, this.helloAt);
          }
        };
      }
      if (this.helloAt === undefined && deferUntilHello && typeof mode === "object") {
        armTimeout(resolveSafeTimeoutDelayMs(mode.beforeHelloMs, { minMs: 0 }));
        pending.onHello = cursorWindow ? undefined : (at) => armTimeout(undefined, at);
      } else if (!split) {
        armTimeout(requestMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, pending);
      const failSend = (error: unknown) => {
        if (retire("CLIENT_SEND_ERROR")) {
          reject(toStringifiedError(error));
        }
      };
      try {
        // Tracing is best effort: a failing tracer must not fail the request.
        if (!options?.traceparent) {
          this.#invoke("trace", () => {
            pending.trace = this.opts.traceRequest?.(method);
          });
        }
        const traceparent = options?.traceparent ?? pending.trace?.traceparent;
        const frame = JSON.stringify({ type: "req", id, method, params });
        const tracedFrame = traceparent
          ? `${frame.slice(0, -1)},"traceparent":${JSON.stringify(traceparent)}}`
          : frame;
        let startOnSend = deferUntilHello === true ? Boolean(mode) : !deferUntilHello && split;
        const send = () => {
          if (
            !isPending() ||
            signal?.aborted ||
            (deadline !== undefined && this.deadlineNow() >= deadline)
          ) {
            return;
          }
          const pause = pending.resend ? this.#bootstrapPause : undefined;
          if (pause && !pause.announced && !pause.timer && !pause.probe) {
            pause.probe = { pending, revision: pause.revision };
          }
          pending.waitingForResume = Boolean(
            pause && (pause.announced || pause.probe?.pending !== pending),
          );
          if (pending.waitingForResume) {
            return;
          }
          try {
            const limit = this.maxPayloadBytes;
            let outgoing = tracedFrame;
            let bytes = new TextEncoder().encode(outgoing).byteLength;
            if (
              limit !== undefined &&
              bytes > limit &&
              traceparent &&
              (method === "node.invoke" ||
                method === "node.invoke.progress" ||
                method === "node.invoke.result")
            ) {
              outgoing = frame;
              bytes = new TextEncoder().encode(outgoing).byteLength;
            }
            if (limit !== undefined && bytes > limit) {
              throw new GatewayPayloadLimitError(bytes, limit);
            }
            if (startOnSend) {
              startOnSend = false;
              armTimeout(requestMs);
            }
            if (!isPending() || pending.expireIfDue?.(this.deadlineNow())) {
              return;
            }
            inFlight = true;
            sender.send(outgoing);
            if (!isPending()) {
              return;
            }
            this.#invoke("sent", () => {
              options?.onDispatch?.(id, expire);
              options?.onSent?.(id);
            });
          } catch (error) {
            failSend(error);
          }
        };
        pending.retryStartup = (retryAfterMs) => {
          pending.resend = send;
          clearTimeout(startupRetry);
          const hint =
            typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
              ? resolveSafeTimeoutDelayMs(retryAfterMs)
              : GATEWAY_STARTUP_RETRY_AFTER_MS;
          startupRetryDelayMs = Math.max(
            hint,
            startupRetryDelayMs > 0 ? Math.min(8_000, startupRetryDelayMs * 2) : 0,
          );
          startupRetry = setTimeout(send, startupRetryDelayMs);
          startupRetry.unref?.();
        };
        if (
          method === "agent.identity.get" ||
          method === "sessions.subscribe" ||
          method === "sessions.groups.list" ||
          method === "question.list" ||
          method === "sessions.list"
        ) {
          pending.resend = send;
        }
        if (deferUntilHello === true) {
          pending.afterHello = send;
        } else {
          send();
        }
      } catch (error) {
        failSend(error);
      }
    });
  }

  handleResponse(frame: ResponseFrame, receivedAt = this.deadlineNow()): void {
    const pending = this.#pending.get(frame.id);
    if (!pending || pending.expireIfDue?.(receivedAt)) {
      return;
    }
    const status = (frame.payload as { status?: unknown } | undefined)?.status;
    if (frame.ok && pending.expectFinal && status === "accepted") {
      if (!pending.acceptedNotified) {
        pending.acceptedNotified = true;
        this.#invoke("accepted", () => pending.onAccepted?.(frame.payload));
      }
      return;
    }
    const startupDetails = frame.error?.details;
    const startupRefusal =
      !frame.ok &&
      isRetryableGatewayStartupUnavailableError(frame.error) &&
      startupDetails !== null &&
      typeof startupDetails === "object" &&
      "method" in startupDetails &&
      startupDetails.method === pending.method;
    if (startupRefusal && !pending.acceptedNotified) {
      if (pending.prepareRetry()) {
        pending.retryStartup?.(frame.error?.retryAfterMs);
        if (
          this.#bootstrapPause?.probe?.pending === pending &&
          this.#bootstrapPause.probe.revision === this.#bootstrapPause.revision
        ) {
          this.resumeBootstrapRequests();
        }
      }
      return;
    }
    if (
      !frame.ok &&
      pending.resend &&
      !pending.acceptedNotified &&
      frame.error?.code === "UNAVAILABLE" &&
      frame.error.retryable === true &&
      (isGatewaySuspendUnavailableError(frame.error) ||
        isGatewayRestartUnavailableError(frame.error))
    ) {
      if (!pending.prepareRetry()) {
        return;
      }
      if (this.#bootstrapPause?.probe?.pending === pending) {
        this.#bootstrapPause.probe = undefined;
      }
      this.pauseBootstrapRequests(
        isGatewayRestartUnavailableError(frame.error)
          ? Math.ceil(
              Math.max(GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS, frame.error.retryAfterMs ?? 0) *
                (1 + Math.random() * 0.2),
            )
          : frame.error.retryAfterMs,
      );
      pending.waitingForResume = true;
      return;
    }
    this.#pending.delete(frame.id);
    if (
      frame.ok &&
      this.#bootstrapPause?.probe?.pending === pending &&
      this.#bootstrapPause.probe.revision === this.#bootstrapPause.revision
    ) {
      this.resumeBootstrapRequests();
    }
    pending.cleanup?.();
    this.#finishTiming(frame.id, pending, frame.ok, frame.ok ? undefined : frame.error?.code);
    if (frame.ok) {
      pending.resolve(frame.payload);
      return;
    }
    const error =
      this.opts.createRequestError?.(frame.error ?? {}) ??
      new GatewayProtocolRequestError(frame.error ?? {});
    retainGatewayResponsePayload(error, frame.payload);
    pending.reject(error);
  }

  flush(error: Error): void {
    this.helloAt = undefined;
    this.settleCursor = undefined;
    this.maxPayloadBytes = MAX_PREAUTH_PAYLOAD_BYTES;
    clearTimeout(this.#bootstrapPause?.timer);
    this.#bootstrapPause = undefined;
    const retired = this.#pending;
    this.#pending = new Map();
    this.#requestSequence = 0;
    for (const [id, pending] of retired) {
      pending.cleanup?.();
      this.#finishTiming(id, pending, false, "CLIENT_CLOSED");
      pending.reject(error);
    }
  }

  #finishTiming(id: string, pending: GatewayPendingRequest, ok: boolean, errorCode?: string): void {
    const endedAtMs = this.nowMs();
    const timing = {
      id,
      method: pending.method,
      ok,
      durationMs: Math.max(0, endedAtMs - pending.startedAtMs),
      startedAtMs: pending.startedAtMs,
      endedAtMs,
      errorCode,
    };
    this.#invoke("request timing", () => this.opts.onRequestTiming?.(timing));
    if (pending.trace) {
      const trace = pending.trace;
      this.#invoke("trace", () => trace.end(timing));
    }
  }

  #invoke(label: string, callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.opts.onCallbackError?.(label, error);
    }
  }
}
