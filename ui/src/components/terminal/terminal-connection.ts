import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type {
  EventFrame,
  SessionsCatalogStartTerminalParams,
  TerminalAttachResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalOpenParams,
  TerminalSessionInfo,
} from "@openclaw/gateway-protocol";
import { readNonEmptyStringPreservingWhitespace } from "@openclaw/normalization-core/string-coerce";
import { BoundedBuffer } from "../../../../src/shared/bounded-buffer.ts";
import { t } from "../../i18n/index.ts";
import { registerTerminalEnglish } from "../../i18n/locales/en-terminal.ts";
import { loadTerminalRestart, persistTerminalRestart } from "./terminal-session-storage.ts";

registerTerminalEnglish();

type TerminalRequestOptions = { timeoutMs?: number | null; signal?: AbortSignal };

export interface TerminalGatewayClient {
  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: TerminalRequestOptions,
  ): Promise<T>;
  addEventListener(listener: (evt: Pick<EventFrame, "event" | "payload">) => void): () => void;
  readonly recoveryScope?: string;
  readonly gatewayUrl?: string;
  readonly recoveryScopeReady?: boolean;
  readonly offlineRecoveryRetired?: boolean;
  forceReconnect(reason: string): void;
}

export type TerminalOpenResult = Omit<TerminalAttachResult, "buffer" | "seq">;
export type { TerminalSessionInfo } from "@openclaw/gateway-protocol";

type TerminalExitInfo = {
  exitCode: number | null;
  signal: number | null;
  reason?: string;
  error?: string;
};

type SessionSink = {
  onData: (data: string) => void;
  onReplay: (replay: {
    data: string;
    newlyObservedFrom: number;
    mode: "initial" | "recovery" | "resume";
    replacement?: TerminalOpenResult;
    signal: AbortSignal;
  }) => void | Promise<void>;
  onExit: (info: TerminalExitInfo) => void;
};

type StreamState = {
  restart?: TerminalExitEvent["restart"];
  restartScope?: string;
  reopening?: Promise<TerminalOpenResult>;
  abort: AbortController;
  sink: SessionSink;
  expectedSeq: number;
  recovering: boolean;
};

type PendingEvent =
  | { kind: "data"; seq: number; data: string }
  | { kind: "exit"; info: TerminalExitInfo };

const TERMINAL_OPEN_WATCHDOG_MS = 35_000;
export class TerminalOpenTimeoutError extends Error {
  constructor(cause: unknown) {
    super("terminal open timed out", { cause });
    this.name = "TerminalOpenTimeoutError";
  }
}

export class TerminalOpenUnusableSessionError extends Error {
  constructor(readonly field: string) {
    super(`terminal session response is missing ${field}`);
    this.name = "TerminalOpenUnusableSessionError";
  }
}

function missingTerminalSessionField(result: Partial<TerminalAttachResult>): string | null {
  for (const field of ["sessionId", "agentId", "shell", "cwd"] as const) {
    if (!readNonEmptyStringPreservingWhitespace(result[field])) {
      return field;
    }
  }
  return null;
}

function assertTerminalReplay(
  result: TerminalAttachResult,
): asserts result is TerminalAttachResult & { seq: number } {
  const missingField =
    missingTerminalSessionField(result) ??
    (typeof result.buffer === "string" ? null : "buffer") ??
    (typeof result.seq === "number" && Number.isSafeInteger(result.seq) ? null : "seq");
  if (missingField) {
    throw new TerminalOpenUnusableSessionError(missingField);
  }
}

function isTerminalOpenRequestTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^gateway request timed out after \d+ms: (?:terminal\.open|sessions\.catalog\.startTerminal)$/u.test(
      error.message,
    )
  );
}

function isTerminalOpenTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "terminal open timed out" || isTerminalOpenRequestTimeout(error))
  );
}

export class TerminalConnection {
  private readonly streams = new Map<string, StreamState>();
  private readonly replacements = new Map<string, string>();
  private readonly pending = new Map<string, BoundedBuffer<PendingEvent>>();
  private unsubscribe: (() => void) | null = null;
  private disposed = false;
  private suspended = false;
  private transportGeneration = 0;
  private pendingOpenCount = 0;

  private static readonly MAX_PENDING_EVENTS = 512;

  constructor(private readonly client: TerminalGatewayClient) {}

  private ensureSubscribed(): void {
    if (this.unsubscribe) {
      return;
    }
    this.unsubscribe = this.client.addEventListener((evt) => {
      if (evt.event === "terminal.data") {
        const payload = evt.payload as Partial<TerminalDataEvent> | undefined;
        if (
          payload?.sessionId &&
          typeof payload.seq === "number" &&
          typeof payload.data === "string"
        ) {
          const frame = { kind: "data" as const, seq: payload.seq, data: payload.data };
          const stream = this.streams.get(payload.sessionId);
          if (stream) {
            this.deliverData(payload.sessionId, stream, frame);
          } else {
            this.bufferEarly(payload.sessionId, frame);
          }
        }
        return;
      }
      if (evt.event === "terminal.exit") {
        const payload = evt.payload as Partial<TerminalExitEvent> | undefined;
        if (payload?.sessionId) {
          const info: TerminalExitInfo = {
            exitCode: payload.exitCode ?? null,
            signal: payload.signal ?? null,
            reason: payload.reason,
            error: payload.error,
          };
          const stream = this.streams.get(payload.sessionId);
          if (stream && payload.reason === "disconnected" && payload.restart && this.restartScope) {
            stream.restart = payload.restart;
            stream.restartScope = this.restartScope;
            persistTerminalRestart(payload.sessionId, stream.restartScope, payload.restart);
            return;
          }
          if (stream && !stream.recovering) {
            this.deliverExit(payload.sessionId, stream, info);
          } else {
            this.bufferEarly(payload.sessionId, { kind: "exit", info });
          }
        }
      }
    });
  }

  open(params: TerminalOpenParams, sink: SessionSink): Promise<TerminalOpenResult> {
    return this.openRequest("terminal.open", params, sink);
  }

  start(
    params: SessionsCatalogStartTerminalParams,
    sink: SessionSink,
  ): Promise<TerminalOpenResult> {
    return this.openRequest("sessions.catalog.startTerminal", params, sink);
  }

  private async openRequest(
    method: "terminal.open" | "sessions.catalog.startTerminal",
    params: TerminalOpenParams | SessionsCatalogStartTerminalParams,
    sink: SessionSink,
  ): Promise<TerminalOpenResult> {
    const generation = this.transportGeneration;
    let result: TerminalOpenResult;
    try {
      result = await this.requestWhileHoldingStream(() =>
        this.client.request<TerminalOpenResult>(method, params, {
          timeoutMs: TERMINAL_OPEN_WATCHDOG_MS,
        }),
      );
    } catch (error) {
      if (generation !== this.transportGeneration || !isTerminalOpenTimeout(error)) {
        throw error;
      }
      if (isTerminalOpenRequestTimeout(error)) {
        this.client.forceReconnect("terminal open watchdog timeout");
      }
      throw new TerminalOpenTimeoutError(error);
    }
    const missingField = missingTerminalSessionField(result);
    if (missingField) {
      if (readNonEmptyStringPreservingWhitespace(result.sessionId)) {
        void this.close(result.sessionId);
      }
      throw new TerminalOpenUnusableSessionError(missingField);
    }
    if (this.disposed || this.suspended || generation !== this.transportGeneration) {
      return result;
    }
    const stream = this.setStream(result.sessionId, sink, {
      expectedSeq: 0,
      recovering: false,
    });
    this.flushPending(result.sessionId, stream);
    return result;
  }

  async attach(previousId: string, sink: SessionSink): Promise<TerminalAttachResult> {
    const generation = this.transportGeneration;
    const result = await this.requestReplay(previousId, this.restartFor(previousId));
    const { sessionId } = result;
    const replaced = previousId !== sessionId;
    const offset = result.seq;
    if (this.disposed || this.suspended || generation !== this.transportGeneration) {
      return result;
    }
    const stream = this.setStream(sessionId, sink, {
      expectedSeq: offset,
      recovering: true,
    });
    const signal = stream.abort.signal;
    try {
      await sink.onReplay({
        data: result.buffer,
        newlyObservedFrom: result.buffer.length,
        mode: "initial",
        ...(replaced ? { replacement: result } : {}),
        signal,
      });
    } catch (error) {
      if (!signal.aborted) {
        this.removeStream(sessionId);
        this.pending.delete(sessionId);
        this.maybeUnsubscribe();
      }
      throw error;
    }
    if (signal.aborted) {
      return result;
    }
    stream.recovering = false;
    if (replaced) {
      this.forgetRestart(previousId);
    }
    this.flushPending(sessionId, stream, offset);
    return result;
  }

  async list(): Promise<TerminalSessionInfo[]> {
    const result = await this.client.request<{ sessions?: TerminalSessionInfo[] }>("terminal.list");
    return result?.sessions ?? [];
  }

  private get restartScope(): string | undefined {
    const { gatewayUrl, recoveryScope } = this.client;
    return gatewayUrl && recoveryScope
      ? JSON.stringify([gatewayCredentialScope(gatewayUrl), recoveryScope])
      : undefined;
  }

  private forgetRestart(sessionId: string): void {
    this.replacements.delete(sessionId);
    persistTerminalRestart(sessionId, undefined);
  }

  restartFor(sessionId: string): TerminalExitEvent["restart"] {
    const stream = this.streams.get(sessionId);
    const scope = this.restartScope;
    return stream?.restart && stream.restartScope === scope
      ? stream.restart
      : loadTerminalRestart(sessionId, scope);
  }

  canRetryAttach(sessionId: string, sessions: TerminalSessionInfo[], error: unknown): boolean {
    const replacement = this.replacements.get(sessionId);
    if (!replacement) {
      if (this.restartFor(sessionId)) {
        return !(error instanceof Error && "retryable" in error && error.retryable === false);
      }
      return sessions.some((session) => session.sessionId === sessionId);
    }
    if (!sessions.some((session) => session.sessionId === replacement)) {
      this.replacements.delete(sessionId);
    }
    return true;
  }

  private requestReplay(
    previousSessionId: string,
    restart?: TerminalExitEvent["restart"],
    stream?: StreamState,
  ) {
    return this.requestWhileHoldingStream(async () => {
      const replacementId = restart && this.replacements.get(previousSessionId);
      let sessionId = replacementId ?? previousSessionId;
      if (restart && !replacementId) {
        const signal = stream?.abort.signal;
        const opening = this.client.request<TerminalOpenResult>(
          "terminal.open",
          {
            agentId: restart.agentId,
            sessionKey: restart.owner?.sessionKey,
            restart: {
              previousSessionId,
              cwd: restart.cwd,
              ownerSessionId: restart.owner?.sessionId,
            },
            cols: 80,
            rows: 24,
          } satisfies TerminalOpenParams,
          { timeoutMs: TERMINAL_OPEN_WATCHDOG_MS },
        );
        if (stream) {
          stream.reopening = opening;
        }
        sessionId = (await opening).sessionId;
        signal?.throwIfAborted();
        this.replacements.set(previousSessionId, sessionId);
      }
      const result = await this.client.request<TerminalAttachResult>("terminal.attach", {
        sessionId,
      });
      assertTerminalReplay(result);
      return result;
    });
  }

  private async requestWhileHoldingStream<T>(run: () => Promise<T>): Promise<T> {
    this.ensureSubscribed();
    this.pendingOpenCount += 1;
    try {
      const result = await run();
      this.pendingOpenCount -= 1;
      return result;
    } catch (err) {
      this.pendingOpenCount -= 1;
      this.maybeUnsubscribe();
      throw err;
    }
  }

  private deliverData(
    sessionId: string,
    stream: StreamState,
    frame: Extract<PendingEvent, { kind: "data" }>,
  ): void {
    if (stream.recovering) {
      this.bufferEarly(sessionId, frame);
      return;
    }
    if (!Number.isSafeInteger(frame.seq)) {
      this.recoverGap(sessionId, stream, frame);
      return;
    }
    const startOfChunk = frame.seq - frame.data.length;
    if (startOfChunk === stream.expectedSeq) {
      stream.expectedSeq = frame.seq;
      stream.sink.onData(frame.data);
      return;
    }
    this.recoverGap(sessionId, stream, frame);
  }

  private recoverGap(
    sessionId: string,
    stream: StreamState,
    gapFrame: Extract<PendingEvent, { kind: "data" }>,
  ): void {
    if (stream.recovering) {
      return;
    }
    const signal = stream.abort.signal;
    void this.reattachStream(sessionId, stream, gapFrame).catch(() => {
      if (!signal.aborted) {
        this.client.forceReconnect("terminal replay failed");
      }
    });
  }

  private async reattachStream(
    sessionId: string,
    stream: StreamState,
    gapFrame?: Extract<PendingEvent, { kind: "data" }>,
  ): Promise<void> {
    stream.recovering = true;
    const signal = stream.abort.signal;
    return this.requestReplay(sessionId, gapFrame ? undefined : this.restartFor(sessionId), stream)
      .then(async (result) => {
        if (signal.aborted) {
          return;
        }
        const offset = result.seq;
        const replaced = result.sessionId !== sessionId;
        const previouslyObservedThrough = replaced ? 0 : stream.expectedSeq;
        const replayStart = offset - result.buffer.length;
        const newlyObservedFrom = Math.max(
          0,
          Math.min(result.buffer.length, previouslyObservedThrough - replayStart),
        );
        await stream.sink.onReplay({
          data: result.buffer,
          newlyObservedFrom,
          mode:
            !replaced &&
            !gapFrame &&
            replayStart <= previouslyObservedThrough &&
            offset >= previouslyObservedThrough
              ? "resume"
              : "recovery",
          ...(replaced ? { replacement: result } : {}),
          signal,
        });
        if (signal.aborted) {
          return;
        }
        if (replaced) {
          this.streams.delete(sessionId);
          this.pending.delete(sessionId);
          this.forgetRestart(sessionId);
          delete stream.restart;
          delete stream.restartScope;
          delete stream.reopening;
          this.streams.set(result.sessionId, stream);
        }
        stream.expectedSeq = offset;
        stream.recovering = false;
        this.flushPending(result.sessionId, stream, offset);
      })
      .catch((error: unknown) => {
        if (signal.aborted) {
          return;
        }
        const queued = this.pending.get(sessionId)?.drain();
        if (gapFrame && queued?.some((event) => event.kind === "exit")) {
          this.pending.delete(sessionId);
          stream.recovering = false;
          stream.sink.onData(gapFrame.data);
          for (const event of queued) {
            if (event.kind === "data") {
              stream.sink.onData(event.data);
            } else {
              this.deliverExit(sessionId, stream, event.info);
              break;
            }
          }
          return;
        }
        stream.recovering = false;
        this.pending.delete(sessionId);
        if (stream.restart && error instanceof Error) {
          throw error;
        }
        throw new Error("terminal replay failed");
      });
  }

  suspend(): void {
    this.suspended = true;
    this.transportGeneration += 1;
    for (const stream of this.streams.values()) {
      stream.abort.abort();
    }
    this.pending.clear();
    this.dropSubscriptions();
  }

  async resume(): Promise<Map<string, unknown>> {
    this.suspended = false;
    const failures = new Map<string, unknown>();
    await Promise.all(
      [...this.streams].map(([sessionId, stream]) => {
        stream.abort.abort();
        stream.abort = new AbortController();
        return this.reattachStream(sessionId, stream).catch((error: unknown) => {
          failures.set(sessionId, error);
        });
      }),
    );
    return failures;
  }

  private flushPending(sessionId: string, stream: StreamState, coveredThroughSeq?: number): void {
    const pending = this.pending.get(sessionId);
    if (!pending) {
      return;
    }
    this.pending.delete(sessionId);
    const events = pending.drain();
    for (const event of events) {
      if (this.streams.get(sessionId) !== stream) {
        break;
      }
      if (
        coveredThroughSeq !== undefined &&
        event.kind === "exit" &&
        event.info.reason === "detached"
      ) {
        continue;
      }
      if (event.kind === "data") {
        if (coveredThroughSeq !== undefined && event.seq <= coveredThroughSeq) {
          continue;
        }
        this.deliverData(sessionId, stream, event);
      } else if (stream.recovering) {
        this.bufferEarly(sessionId, event);
      } else {
        this.deliverExit(sessionId, stream, event.info);
      }
    }
  }

  private deliverExit(sessionId: string, stream: StreamState, info: TerminalExitInfo): void {
    this.removeStream(sessionId);
    stream.sink.onExit(info);
    this.pending.delete(sessionId);
    this.maybeUnsubscribe();
  }

  private setStream(
    sessionId: string,
    sink: SessionSink,
    state: Pick<StreamState, "expectedSeq" | "recovering">,
  ): StreamState {
    this.removeStream(sessionId);
    const stream = { abort: new AbortController(), sink, ...state };
    this.streams.set(sessionId, stream);
    return stream;
  }

  private removeStream(sessionId: string): void {
    this.streams.get(sessionId)?.abort.abort();
    this.streams.delete(sessionId);
  }

  private bufferEarly(sessionId: string, event: PendingEvent): void {
    const buffer =
      this.pending.get(sessionId) ??
      new BoundedBuffer<PendingEvent>(TerminalConnection.MAX_PENDING_EVENTS, {
        mode: "drop-oldest",
      });
    this.pending.set(sessionId, buffer);
    buffer.push(event);
  }

  input(sessionId: string, data: string): Promise<void> {
    return this.requestAction("terminal.input", sessionId, { sessionId, data });
  }

  resize(sessionId: string, cols: number, rows: number): Promise<void> {
    return this.requestAction("terminal.resize", sessionId, { sessionId, cols, rows });
  }

  private async requestAction(method: string, sessionId: string, params: unknown): Promise<void> {
    const stream = this.streams.get(sessionId);
    const signal = stream?.abort.signal;
    if (this.suspended || this.disposed || stream?.recovering) {
      throw new Error(t("terminal.inputPaused"));
    }
    const result = await this.client.request<{ ok: boolean }>(method, params);
    if (result == null || signal?.aborted) {
      throw new Error(t("terminal.deliveryFailed"));
    }
    if (result.ok || !stream || this.streams.get(sessionId) !== stream) {
      return;
    }
    this.deliverExit(sessionId, stream, {
      exitCode: null,
      signal: null,
      reason: "disconnected",
      error: "Terminal session is no longer available. Open a new terminal session.",
    });
  }

  release(sessionId: string): void {
    this.forgetRestart(sessionId);
    this.removeStream(sessionId);
    this.pending.delete(sessionId);
    this.maybeUnsubscribe();
  }

  async close(sessionId: string): Promise<void> {
    const replacement = this.replacements.get(sessionId);
    this.forgetRestart(sessionId);
    const reopening = this.streams.get(sessionId)?.reopening;
    this.removeStream(sessionId);
    this.pending.delete(sessionId);
    const target = reopening
      ? await reopening.then(
          (result) => result.sessionId,
          () => sessionId,
        )
      : (replacement ?? sessionId);
    await this.client.request("terminal.close", { sessionId: target }).catch(() => undefined);
    this.pending.delete(target);
    this.maybeUnsubscribe();
  }

  get size(): number {
    return this.streams.size;
  }

  dispose(): void {
    this.disposed = true;
    for (const stream of this.streams.values()) {
      stream.abort.abort();
    }
    this.streams.clear();
    this.replacements.clear();
    this.pending.clear();
    this.dropSubscriptions();
  }

  private maybeUnsubscribe(): void {
    if (this.streams.size === 0 && this.pendingOpenCount === 0) {
      this.pending.clear();
      this.dropSubscriptions();
    }
  }

  private dropSubscriptions(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}
