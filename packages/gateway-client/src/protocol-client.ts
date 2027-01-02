import type { EventFrame, HelloOk } from "@openclaw/gateway-protocol";
import {
  isGatewayEventFrame,
  isGatewayResponseFrame,
  type GATEWAY_SERVER_CAPS,
} from "@openclaw/gateway-protocol/frame-guards";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { toStringifiedError } from "@openclaw/normalization-core/stringified-error";
import { resolveSleepDelayMs, RetrySupervisor, sleepWithAbort } from "@openclaw/retry";
import { GatewayEventListeners } from "./event-listeners.js";
import {
  GatewayPendingRequests,
  type GatewayProtocolRequestTiming,
  type GatewayRequestTrace,
} from "./pending-request.js";
import type {
  CloseSnapshot,
  ConnectTimingState,
  GatewayProtocolClientOptions,
  GatewayProtocolCloseContext,
  GatewayProtocolSocket,
  GatewayProtocolTiming,
} from "./protocol-client-contract.js";
import {
  GatewayPayloadLimitError,
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
  type GatewayProtocolRequestOptions,
} from "./protocol-request.js";
import { clearGatewayConnectTimeout, startGatewayConnectTimeout } from "./timeouts.js";

export {
  GatewayPayloadLimitError,
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
  type GatewayProtocolRequestOptions,
  type GatewayProtocolRequestTiming,
  type GatewayRequestTrace,
};

export type {
  GatewayProtocolCloseContext,
  GatewayProtocolConnectAuthority,
  GatewayProtocolSocket,
  GatewayProtocolSocketHandlers,
  GatewayProtocolTiming,
} from "./protocol-client-contract.js";

const CHAT_CURSOR_SUBSCRIBE_PIPELINE: typeof GATEWAY_SERVER_CAPS.CHAT_CURSOR_SUBSCRIBE_PIPELINE =
  "chat-cursor-subscribe-pipeline-v1";

const enum Handshake {
  Waiting = 0,
  Preparing = 1,
  ConnectSent = 2,
  CursorSent = 3,
  Hello = 4,
  Ready = 5,
}

const DEFAULT_CONNECT_FAILURE: Readonly<
  ReturnType<NonNullable<GatewayProtocolClientOptions<unknown>["onConnectPlanError"]>>
> = Object.freeze({ closeCode: 1008, closeReason: "connect failed" });
const PLANNED_RESTART_WINDOW_MS = 90_000;
const PLANNED_RESTART_TIERS_MS: readonly Readonly<{ untilElapsedMs: number; retryMs: number }>[] = [
  { untilElapsedMs: 10_000, retryMs: 200 },
  { untilElapsedMs: 35_000, retryMs: 500 },
  { untilElapsedMs: PLANNED_RESTART_WINDOW_MS, retryMs: 1_500 },
];
const PLANNED_RESTART_CLOSE_REASONS = new Set(["", "service restart", "gateway-shutdown"]);

export class GatewayProtocolClient<TPlan> {
  #socket: GatewayProtocolSocket | null = null;
  readonly #requests: GatewayPendingRequests;
  readonly #listeners = new GatewayEventListeners<EventFrame>();
  #stopped = true;
  #generation = 0;
  #connectionAbort: AbortController | null = null;
  #lastSeq: number | null = null;
  #challenge?: { nonce: string; ts: number | null; capabilities: string[] };
  #handshake = Handshake.Waiting;
  #handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectSupervisor: RetrySupervisor;
  #reconnectSignal: AbortSignal | null = null;
  #shutdownNotice: "none" | "planned-restart" | "stop" = "none";
  #localCloseInitiated = false;
  #plannedRestartStartedAtMs: number | null = null;
  #plannedRestartWindowUntilMs: number | null = null;
  #socketOpened = false;
  #connectFailure: GatewayProtocolCloseContext["connectFailure"];
  #connectTiming: ConnectTimingState | null = null;
  #stoppedSocket?: { socket: GatewayProtocolSocket; context: CloseSnapshot };

  constructor(private readonly opts: GatewayProtocolClientOptions<TPlan>) {
    this.reconnectSupervisor = new RetrySupervisor({
      initialMs: opts.reconnect.initialMs,
      maxMs: opts.reconnect.maxMs,
      factor: opts.reconnect.multiplier,
      jitter: 0,
    });
    this.#requests = new GatewayPendingRequests(opts);
  }

  get connected(): boolean {
    return this.#socket?.isOpen() ?? false;
  }

  get hasPendingRequests(): boolean {
    return this.#requests.hasPending;
  }

  get connecting(): boolean {
    return this.#handshake > Handshake.Waiting && this.#handshake < Handshake.Hello;
  }

  get opening(): boolean {
    return this.#socket !== null && !this.#socketOpened;
  }

  get hasUnboundedPendingRequests(): boolean {
    return this.#requests.hasUnboundedPending;
  }

  get inPlannedRestartWindow(): boolean {
    return (
      this.#plannedRestartWindowUntilMs !== null &&
      this.#requests.deadlineNow() < this.#plannedRestartWindowUntilMs
    );
  }

  start(): void {
    if (this.#socket || this.#reconnectSignal) {
      return;
    }
    this.#stopped = false;
    this.#clearPlannedRestartState();
    this.reconnectSupervisor.cancel();
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#connectionAbort?.abort();
    this.#clearHandshakeTimer();
    this.#clearPlannedRestartState();
    this.#reconnectSignal = null;
    this.reconnectSupervisor.reset();
    const socket = this.#socket;
    if (socket && this.opts.notifyStoppedClose) {
      this.#stoppedSocket = { socket, context: this.#closeContext() };
    }
    this.#socket = null;
    this.#connectFailure = undefined;
    this.#connectTiming = null;
    this.#requests.flush(new Error("gateway client stopped"));
    socket?.close();
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: GatewayProtocolRequestOptions,
  ): Promise<T> {
    const socket = this.#socket;
    if (!socket || (this.#socketOpened && !socket.isOpen())) {
      return Promise.reject(new Error("gateway not connected"));
    }
    if (typeof method !== "string" || method.length === 0) {
      return Promise.reject(new Error("invalid request frame: method must be a non-empty string"));
    }
    if (this.#connectFailure) {
      return Promise.reject(this.#connectFailure.error);
    }
    let defer: boolean | "cursor" = this.#handshake !== Handshake.Ready;
    if (
      this.#handshake === Handshake.ConnectSent &&
      this.#requests.helloAt === undefined &&
      method === "sessions.messages.subscribe" &&
      this.#challenge?.capabilities.includes(CHAT_CURSOR_SUBSCRIBE_PIPELINE) &&
      typeof asRecord(asRecord(params).initialHistory).cursor === "string"
    ) {
      this.#handshake = Handshake.CursorSent;
      defer = "cursor";
    }
    return this.#requests.request<T>(socket, method, params, options, defer);
  }

  addEventListener(listener: (event: EventFrame) => void): () => void {
    return this.#listeners.add(listener);
  }

  closeSocket(code?: number, reason?: string): void {
    this.#localCloseInitiated = true;
    this.#connectionAbort?.abort();
    this.#socket?.close(code, reason);
  }

  resetReconnectBackoff(initialMs: number): void {
    this.#clearPlannedRestartState();
    this.#reconnectSignal = null;
    this.reconnectSupervisor.reset(initialMs);
  }

  recordTiming(
    phase: GatewayProtocolTiming<TPlan>["phase"],
    generation: number,
    plan?: TPlan,
    detail?: unknown,
  ): void {
    const now = this.#requests.nowMs();
    const state = this.#connectTiming;
    if (!state || state.generation !== generation) {
      return;
    }
    state.hasChallenge ||= phase === "challenge";
    state.usedFallback ||= phase === "fallback";
    this.#invoke("connect timing", () =>
      this.opts.onTiming?.({
        phase,
        generation,
        durationMs: Math.max(0, now - state.startedAtMs),
        phaseDurationMs: Math.max(0, now - state.lastAtMs),
        hasChallenge: state.hasChallenge,
        usedFallback: state.usedFallback,
        plan,
        detail,
      }),
    );
    state.lastAtMs = now;
    if (phase === "hello" || phase === "failed") {
      this.#connectTiming = null;
    }
  }

  #connect(): void {
    if (this.#stopped) {
      return;
    }
    const generation = this.#generation + 1;
    this.#lastSeq = null;
    this.#challenge = undefined;
    this.#handshake = Handshake.Waiting;
    this.#socketOpened = false;
    this.#localCloseInitiated = false;
    this.#shutdownNotice = "none";
    this.#connectFailure = undefined;
    let socket: GatewayProtocolSocket;
    try {
      socket = this.opts.createSocket({
        open: () => {
          if (!this.#isActive(socket, generation)) {
            return;
          }
          this.#socketOpened = true;
          this.recordTiming("socket-open", generation);
          if (this.#challenge) {
            this.#sendConnect(socket, generation);
            return;
          }
          this.#clearHandshakeTimer();
          const armedAt = Date.now();
          this.#handshakeTimer = setTimeout(() => {
            this.#handshakeTimer = null;
            if (
              !this.#isConnectCurrent(socket, generation) ||
              this.#handshake !== Handshake.Waiting
            ) {
              return;
            }
            if (this.opts.handshake.mode === "fallback") {
              this.recordTiming("fallback", generation);
              this.#sendConnect(socket, generation);
              return;
            }
            const elapsedMs = Date.now() - armedAt;
            const error = new Error(
              this.opts.handshake.timeoutMessage?.(elapsedMs) ??
                `gateway connect challenge timeout after ${elapsedMs}ms`,
            );
            this.opts.onConnectError?.(error);
            socket.close(1008, "connect challenge timeout");
          }, this.opts.handshake.timeoutMs);
          this.#handshakeTimer.unref?.();
        },
        message: (data) => this.#handleMessage(socket, generation, data),
        close: (code, reason) => {
          if (this.#socket !== socket) {
            if (this.#stoppedSocket?.socket === socket) {
              const context = { ...this.#stoppedSocket.context, code, reason };
              this.#stoppedSocket = undefined;
              this.#invoke("close", () =>
                this.opts.onClose?.(context, { retry: false, notify: true }),
              );
            }
            return;
          }
          this.#socket = null;
          const closing = this.#connectionAbort;
          this.#clearHandshakeTimer();
          const context: GatewayProtocolCloseContext = {
            ...this.#closeContext(),
            code,
            reason,
            generation,
          };
          const shutdownNotice = this.#shutdownNotice;
          const localCloseInitiated = this.#localCloseInitiated;
          this.#shutdownNotice = "none";
          this.#localCloseInitiated = false;
          this.#connectFailure = undefined;
          const decision = this.opts.resolveClose(context);
          this.#requests.flush(
            decision.pendingError ??
              context.connectFailure?.error ??
              new Error(`gateway closed (${code}): ${reason}`),
          );
          this.#invoke("close", () => this.opts.onClose?.(context, decision));
          closing?.abort();
          // A close callback can reconnect synchronously and already own the next socket or retry.
          if (
            !this.#stopped &&
            !this.#socket &&
            !this.#reconnectSignal &&
            this.#generation === generation
          ) {
            const now = this.#requests.deadlineNow();
            if (context.helloReceived) {
              if (
                shutdownNotice === "planned-restart" ||
                (code === 1012 &&
                  shutdownNotice !== "stop" &&
                  !localCloseInitiated &&
                  PLANNED_RESTART_CLOSE_REASONS.has(reason.trim().toLowerCase()))
              ) {
                this.#plannedRestartStartedAtMs = now;
                this.#plannedRestartWindowUntilMs = now + PLANNED_RESTART_WINDOW_MS;
              } else {
                this.#clearPlannedRestartWindow();
              }
            } else if (
              !decision.retry ||
              localCloseInitiated ||
              shutdownNotice === "stop" ||
              (context.connectFailure !== undefined &&
                context.connectFailure.reconnectDelayMs === undefined &&
                code !== 1006 &&
                code !== 1012 &&
                code !== 1013)
            ) {
              this.#clearPlannedRestartWindow();
            }
            const inPlannedRestartWindow =
              this.#plannedRestartWindowUntilMs !== null && now < this.#plannedRestartWindowUntilMs;
            if (!inPlannedRestartWindow) {
              this.#clearPlannedRestartWindow();
            }
            if (decision.retry) {
              const error = decision.pendingError ?? context.connectFailure?.error;
              const retryAfterMs =
                error instanceof GatewayProtocolRequestError &&
                error.retryable &&
                error.retryAfterMs !== undefined &&
                Number.isFinite(error.retryAfterMs) &&
                error.retryAfterMs > 0
                  ? error.retryAfterMs
                  : undefined;
              this.#scheduleReconnect(
                decision.reconnectDelayMs ?? context.connectFailure?.reconnectDelayMs,
                retryAfterMs,
                inPlannedRestartWindow ? now : undefined,
              );
            }
          }
        },
        error: (error) => {
          if (!this.#isActive(socket, generation) || this.#handshake !== Handshake.Waiting) {
            return;
          }
          this.#connectFailure = { error };
          this.opts.onConnectError?.(error);
        },
      });
    } catch (error) {
      const normalized = toStringifiedError(error);
      this.opts.onSocketFactoryError?.(normalized);
      this.opts.onConnectError?.(normalized);
      if (this.opts.rethrowSocketFactoryError?.(normalized)) {
        if (this.#generation > 0 && !this.#stopped && !this.#socket && !this.#reconnectSignal) {
          this.opts.onReconnectStopped?.(normalized);
        }
        throw normalized;
      }
      if (
        this.opts.shouldRetrySocketFactoryError?.(normalized) &&
        !this.#stopped &&
        !this.#socket &&
        !this.#reconnectSignal
      ) {
        this.#scheduleReconnect();
      } else if (
        this.#generation > 0 &&
        !this.#stopped &&
        !this.#socket &&
        !this.#reconnectSignal
      ) {
        this.opts.onReconnectStopped?.(normalized);
      }
      return;
    }
    this.#generation = generation;
    this.#connectionAbort = new AbortController();
    this.#socket = socket;
    const now = this.#requests.nowMs();
    this.#connectTiming = {
      generation,
      startedAtMs: now,
      lastAtMs: now,
      hasChallenge: false,
      usedFallback: false,
    };
  }

  #sendConnect(socket: GatewayProtocolSocket, generation: number): void {
    if (!this.#isConnectCurrent(socket, generation) || this.#handshake !== Handshake.Waiting) {
      return;
    }
    this.#handshake = Handshake.Preparing;
    this.#clearHandshakeTimer();
    this.#handshakeTimer = startGatewayConnectTimeout(() => {
      if (this.#isActive(socket, generation) && this.#handshake < Handshake.Hello) {
        socket.close(4000, "connect timeout");
      }
    }, this.opts.connectTimeoutMs);
    let planOrPromise: TPlan | Promise<TPlan>;
    try {
      planOrPromise = this.opts.buildConnectPlan({
        ...this.#connectContext(socket, generation),
        serverCapabilities: this.#challenge?.capabilities ?? [],
      });
    } catch (error) {
      this.#handleConnectPlanError(socket, generation, error);
      return;
    }
    if (planOrPromise instanceof Promise) {
      void planOrPromise
        .then((plan) => this.#sendConnectPlan(socket, generation, plan))
        .catch((error: unknown) => this.#handleConnectPlanError(socket, generation, error));
      return;
    }
    this.#sendConnectPlan(socket, generation, planOrPromise);
  }

  #handleConnectPlanError(socket: GatewayProtocolSocket, generation: number, error: unknown): void {
    if (!this.#isConnectCurrent(socket, generation)) {
      return;
    }
    const normalized = toStringifiedError(error);
    const outcome = this.opts.onConnectPlanError?.(normalized) ?? DEFAULT_CONNECT_FAILURE;
    this.opts.onConnectError?.(outcome.error ?? normalized);
    if (outcome.stop) {
      this.#stopped = true;
    }
    socket.close(outcome.closeCode, outcome.closeReason);
  }

  #sendConnectPlan(socket: GatewayProtocolSocket, generation: number, plan: TPlan): void {
    const isCurrent = () => this.#isConnectCurrent(socket, generation);
    if (!isCurrent()) {
      return;
    }
    const context = {
      ...this.#connectContext(socket, generation),
      plan,
    };
    this.recordTiming("connect-plan-ready", generation, plan);
    void this.#requests
      .request<HelloOk>(socket, "connect", this.opts.buildConnectParams(plan), {
        timeoutMs: null,
        onSent: () => {
          this.#handshake = Math.max(this.#handshake, Handshake.ConnectSent);
          this.recordTiming("request-sent", generation, plan);
        },
      })
      .then(async (hello) => {
        // Closing transports remain current until their close callback runs;
        // a late response must not publish readiness or reset reconnect backoff.
        if (!isCurrent()) {
          return;
        }
        this.#handshake = Handshake.Hello;
        this.#requests.maxPayloadBytes = hello.policy?.maxPayload;
        this.#requests.setSuspensionPhase(hello.snapshot?.suspension?.phase);
        this.#clearHandshakeTimer();
        this.#connectFailure = undefined;
        this.recordTiming("hello", generation, plan);
        const accepted = this.opts.onConnectHello?.(hello, context);
        if (accepted instanceof Promise) {
          await accepted;
        }
        if (!isCurrent()) {
          return;
        }
        this.#clearPlannedRestartWindow();
        this.reconnectSupervisor.reset();
        this.#invoke("hello", () => this.opts.onHello?.(hello));
        // Keep reentrant hello/onSent requests behind earlier held work.
        this.#requests.releaseHeldRequests(isCurrent);
        if (isCurrent()) {
          this.#handshake = Handshake.Ready;
        }
      })
      .catch(async (error: unknown) => {
        if (!this.#isActive(socket, generation)) {
          return;
        }
        const requestError =
          error instanceof GatewayProtocolRequestError
            ? error
            : new GatewayProtocolRequestError({ message: String(error) });
        this.#connectFailure = { error: requestError };
        const outcome =
          this.opts.onConnectFailure?.(requestError, context) ?? DEFAULT_CONNECT_FAILURE;
        const decision = outcome instanceof Promise ? await outcome : outcome;
        if (!this.#isActive(socket, generation)) {
          return;
        }
        this.#connectFailure = {
          error: requestError,
          reconnectDelayMs: decision.reconnectDelayMs,
        };
        if (decision.keepOpen) {
          this.#clearHandshakeTimer();
          this.#requests.settleCursor?.(requestError);
          if (this.#isActive(socket, generation)) {
            this.#requests.flush(requestError);
          }
          return;
        }
        if (decision.stop) {
          this.#stopped = true;
        }
        this.#connectionAbort?.abort();
        socket.close(decision.closeCode, decision.closeReason);
      })
      .catch((error: unknown) => {
        if (!isCurrent()) {
          return;
        }
        this.opts.onConnectError?.(toStringifiedError(error));
        this.closeSocket(DEFAULT_CONNECT_FAILURE.closeCode, DEFAULT_CONNECT_FAILURE.closeReason);
      });
  }

  #handleMessage(socket: GatewayProtocolSocket, generation: number, raw: string): void {
    if (!this.#canDeliver(socket, generation)) {
      return;
    }
    const receivedAt = this.#requests.deadlineNow();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      this.opts.onParseError?.(error);
      return;
    }
    if (isGatewayEventFrame(parsed)) {
      this.opts.onActivity?.();
      if (parsed.event === "connect.challenge") {
        const payload = parsed.payload as
          | { nonce?: unknown; ts?: unknown; capabilities?: unknown }
          | undefined;
        const nonce = typeof payload?.nonce === "string" ? payload.nonce.trim() : "";
        if (!nonce) {
          if (this.opts.handshake.mode === "require-challenge") {
            const error = new Error("gateway connect challenge missing nonce");
            this.opts.onConnectError?.(error);
            socket.close(1008, "connect challenge missing nonce");
          }
          return;
        }
        const ts = payload?.ts;
        this.#challenge = {
          nonce,
          ts: typeof ts === "number" && Number.isSafeInteger(ts) && ts >= 0 ? ts : null,
          capabilities: filterStringEntries(payload?.capabilities),
        };
        this.recordTiming("challenge", generation);
        this.#sendConnect(socket, generation);
        return;
      }
      const seq = parsed.seq;
      if (seq !== undefined) {
        if (this.#lastSeq !== null && seq > this.#lastSeq + 1) {
          const expected = this.#lastSeq + 1;
          const state = asRecord(parsed.payload).state;
          if (
            parsed.event === "chat" &&
            (state === "final" || state === "error" || state === "aborted")
          ) {
            this.#dispatchEvent(socket, generation, parsed);
          }
          if (!this.#canDeliver(socket, generation)) {
            return;
          }
          this.#invoke("gap", () => this.opts.onGap?.({ expected, received: seq }));
          if (this.#canDeliver(socket, generation)) {
            this.closeSocket(4000, "event sequence gap");
          }
          return;
        }
        this.#lastSeq = seq;
      }
      this.#dispatchEvent(socket, generation, parsed);
      return;
    }
    if (!isGatewayResponseFrame(parsed)) {
      return;
    }
    if (this.#requests.helloAt === undefined && socket.isOpen()) {
      this.#requests.receiveHello(parsed, receivedAt);
      if (!this.#canDeliver(socket, generation)) {
        return;
      }
    }
    this.opts.onActivity?.(parsed.id);
    this.#requests.handleResponse(parsed, receivedAt);
  }

  #dispatchEvent(socket: GatewayProtocolSocket, generation: number, event: EventFrame): void {
    const listeners = this.#listeners.snapshot();
    if (event.event === "gateway.suspension") {
      this.#requests.setSuspensionPhase(asRecord(event.payload).phase);
    } else if (event.event === "shutdown") {
      const expectedMs = asRecord(event.payload).restartExpectedMs;
      if (typeof expectedMs === "number" && Number.isFinite(expectedMs) && expectedMs >= 0) {
        this.#requests.setSuspensionPhase("draining");
        this.#shutdownNotice = "planned-restart";
      } else {
        this.#shutdownNotice = "stop";
      }
    }
    this.#invoke("event", () => this.opts.onEvent?.(event));
    for (const [listener, subscription] of listeners) {
      if (!this.#canDeliver(socket, generation)) {
        return;
      }
      if (this.#listeners.isCurrent(listener, subscription)) {
        this.#invoke("event listener", () => listener(event));
      }
    }
  }

  #clearPlannedRestartWindow(): void {
    this.#plannedRestartStartedAtMs = null;
    this.#plannedRestartWindowUntilMs = null;
  }

  #clearPlannedRestartState(): void {
    this.#shutdownNotice = "none";
    this.#localCloseInitiated = false;
    this.#clearPlannedRestartWindow();
  }

  #resolvePlannedRestartBaseMs(now: number): number {
    const elapsedMs = Math.max(0, now - (this.#plannedRestartStartedAtMs ?? now));
    const tierMs =
      PLANNED_RESTART_TIERS_MS.find((tier) => elapsedMs < tier.untilElapsedMs)?.retryMs ??
      PLANNED_RESTART_TIERS_MS.at(-1)!.retryMs;
    return elapsedMs < PLANNED_RESTART_TIERS_MS[0]!.untilElapsedMs
      ? Math.min(tierMs, this.opts.reconnect.initialMs, this.opts.reconnect.maxMs)
      : Math.min(tierMs, this.opts.reconnect.maxMs);
  }

  #scheduleReconnect(overrideMs?: number, retryFloorMs = 0, plannedRestartNowMs?: number): void {
    const plannedBaseMs =
      plannedRestartNowMs !== undefined && overrideMs === undefined
        ? this.#resolvePlannedRestartBaseMs(plannedRestartNowMs)
        : undefined;
    const supervisorOverrideMs = overrideMs ?? plannedBaseMs;
    if (supervisorOverrideMs !== undefined) {
      this.reconnectSupervisor.nextDelayOverrideMs = supervisorOverrideMs;
    }
    const retry = this.reconnectSupervisor.next();
    if (!retry) {
      return;
    }
    this.#reconnectSignal = retry.signal;
    let delayMs = overrideMs;
    if (delayMs === undefined) {
      const base = Math.max(retry.delayMs, retryFloorMs);
      const ceiling = Math.max(
        this.opts.reconnect.maxMs,
        Math.min(Number.MAX_VALUE, retryFloorMs * 1.2),
      );
      const lower = Math.max(retryFloorMs, Math.min(base, ceiling / 1.2));
      const upper = Math.min(base * 1.2, ceiling);
      delayMs = Math.ceil(lower + Math.random() * (upper - lower));
    }
    delayMs = resolveSleepDelayMs(delayMs);
    void sleepWithAbort(delayMs, retry.signal).then(
      () => {
        if (this.#reconnectSignal !== retry.signal) {
          return;
        }
        this.#reconnectSignal = null;
        this.#invoke("reconnect", () => this.#connect());
      },
      () => {
        if (this.#reconnectSignal === retry.signal) {
          this.#reconnectSignal = null;
        }
      },
    );
    this.#invoke("reconnect scheduled", () =>
      this.opts.onReconnectScheduled?.(delayMs, retry.signal),
    );
  }

  #closeContext(): CloseSnapshot {
    return {
      generation: this.#generation,
      socketOpened: this.#socketOpened,
      helloReceived: this.#handshake >= Handshake.Hello,
      connectRequestSent: this.#handshake >= Handshake.ConnectSent,
      connectFailure: this.#connectFailure,
    };
  }

  #canDeliver(socket: GatewayProtocolSocket, generation: number): boolean {
    return this.#isActive(socket, generation) && !this.#connectionAbort?.signal.aborted;
  }

  #isConnectCurrent(socket: GatewayProtocolSocket, generation: number): boolean {
    return this.#canDeliver(socket, generation) && socket.isOpen();
  }

  #connectContext(socket: GatewayProtocolSocket, generation: number) {
    const signal = this.#connectionAbort?.signal;
    if (!signal) {
      throw new Error("gateway connection authority is unavailable");
    }
    return {
      generation,
      nonce: this.#challenge?.nonce ?? null,
      challengeTs: this.#challenge?.ts,
      signal,
      assertCurrent: () => {
        signal.throwIfAborted();
        if (!this.#isConnectCurrent(socket, generation)) {
          throw new Error("gateway connection retired");
        }
      },
    };
  }

  #isActive(socket: GatewayProtocolSocket, generation: number): boolean {
    return !this.#stopped && this.#socket === socket && this.#generation === generation;
  }

  #clearHandshakeTimer(): void {
    this.#handshakeTimer = clearGatewayConnectTimeout(this.#handshakeTimer);
  }

  #invoke(label: string, callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.opts.onCallbackError?.(label, error);
    }
  }
}
