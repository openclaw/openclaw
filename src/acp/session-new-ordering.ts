import type { AnyMessage, JsonRpcId } from "@agentclientprotocol/sdk";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const SESSION_ESTABLISHING_METHODS = new Set(["session/load", "session/resume"]);

const MAX_QUEUED_UPDATES_PER_SESSION = 256;

type QueuedUpdate = { sessionId: string; message: AnyMessage };

export class AcpSessionNewOrdering {
  private readonly establishedSessionIds = new Set<string>();
  private readonly queue: QueuedUpdate[] = [];
  private readonly queuedPerSession = new Map<string, number>();
  private readonly provisionalSessions = new Map<JsonRpcId, string>();
  private readonly provisionalClaims = new Map<string, number>();
  private readonly pendingNewSessionRequestIds = new Set<JsonRpcId>();

  observeInbound(message: AnyMessage): void {
    const messageObject = asOptionalRecord(message);
    const method = messageObject?.method;
    const requestId = readRequestId(messageObject?.id);
    if (messageObject?.jsonrpc !== "2.0" || typeof method !== "string" || requestId === undefined) {
      return;
    }

    if (method === "session/new") {
      this.pendingNewSessionRequestIds.add(requestId);
      return;
    }

    const sessionId = readSessionId(messageObject?.params);
    if (!sessionId) {
      return;
    }

    if (SESSION_ESTABLISHING_METHODS.has(method)) {
      this.provisionalSessions.set(requestId, sessionId);
      this.provisionalClaims.set(sessionId, (this.provisionalClaims.get(sessionId) ?? 0) + 1);
      return;
    }

    if (method === "session/close") {
      this.forget(sessionId);
    }
  }

  forget(sessionId: string): void {
    this.establishedSessionIds.delete(sessionId);
  }

  transformOutbound(
    message: AnyMessage,
    controller: TransformStreamDefaultController<AnyMessage>,
  ): void {
    const emit = (queued: AnyMessage) => controller.enqueue(queued);
    this.drain(emit);

    const messageObject = asOptionalRecord(message);
    const responseId = isJsonRpcResponse(messageObject)
      ? readRequestId(messageObject?.id)
      : undefined;
    if (responseId !== undefined) {
      const claimed = this.provisionalSessions.get(responseId);
      if (claimed !== undefined) {
        this.provisionalSessions.delete(responseId);
        const remaining = (this.provisionalClaims.get(claimed) ?? 1) - 1;
        if (remaining > 0) {
          this.provisionalClaims.set(claimed, remaining);
        } else {
          this.provisionalClaims.delete(claimed);
        }
        if (messageObject?.error === undefined) {
          this.establishedSessionIds.add(claimed);
        }
      }
    }
    if (responseId !== undefined && this.pendingNewSessionRequestIds.delete(responseId)) {
      emit(message);
      const establishedSessionId = readSessionId(messageObject?.result);
      if (establishedSessionId) {
        this.establishedSessionIds.add(establishedSessionId);
        this.releaseSession(establishedSessionId, emit);
      }
      this.drain(emit);
      return;
    }

    const sessionId = readSessionId(messageObject?.params);
    if (
      messageObject?.method === "session/update" &&
      sessionId &&
      this.shouldQueue(sessionId) &&
      this.enqueue(sessionId, message, emit)
    ) {
      return;
    }

    emit(message);
  }

  private isRecognized(sessionId: string): boolean {
    return this.establishedSessionIds.has(sessionId) || this.provisionalClaims.has(sessionId);
  }

  private shouldQueue(sessionId: string): boolean {
    if (this.queuedPerSession.has(sessionId)) {
      return true;
    }
    if (this.isRecognized(sessionId)) {
      return false;
    }
    return this.pendingNewSessionRequestIds.size > 0;
  }

  private enqueue(
    sessionId: string,
    message: AnyMessage,
    emit: (message: AnyMessage) => void,
  ): boolean {
    const queued = this.queuedPerSession.get(sessionId) ?? 0;
    if (queued >= MAX_QUEUED_UPDATES_PER_SESSION) {
      this.releaseSession(sessionId, emit);
      return false;
    }
    this.queue.push({ sessionId, message });
    this.queuedPerSession.set(sessionId, queued + 1);
    return true;
  }

  private releaseSession(sessionId: string, emit: (message: AnyMessage) => void): void {
    if (!this.queuedPerSession.delete(sessionId)) {
      return;
    }
    let kept = 0;
    for (const entry of this.queue) {
      if (entry.sessionId === sessionId) {
        emit(entry.message);
        continue;
      }
      this.queue[kept] = entry;
      kept += 1;
    }
    this.queue.length = kept;
  }

  private drain(emit: (message: AnyMessage) => void): void {
    if (this.queue.length === 0) {
      return;
    }
    const nothingOutstanding = this.pendingNewSessionRequestIds.size === 0;
    let released = 0;
    for (const entry of this.queue) {
      if (!nothingOutstanding && !this.isRecognized(entry.sessionId)) {
        break;
      }
      emit(entry.message);
      const remaining = this.queuedPerSession.get(entry.sessionId) ?? 1;
      if (remaining <= 1) {
        this.queuedPerSession.delete(entry.sessionId);
      } else {
        this.queuedPerSession.set(entry.sessionId, remaining - 1);
      }
      released += 1;
    }
    if (released > 0) {
      this.queue.splice(0, released);
    }
  }
}

function isJsonRpcResponse(value: Record<string, unknown> | undefined): boolean {
  if (value === undefined || "method" in value) {
    return false;
  }
  if (value.id === null && asOptionalRecord(value.error)?.code === -32600) {
    return false;
  }
  return value.result !== undefined || value.error !== undefined;
}

function readRequestId(value: unknown): JsonRpcId | undefined {
  return value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
    ? value
    : undefined;
}

function readSessionId(value: unknown): string | undefined {
  const sessionId = asOptionalRecord(value)?.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
}
