import {
  GatewayChatStreamProjection,
  type EventFrame,
  type GatewayProtocolRequestOptions,
} from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonEmptyStringPreservingWhitespace as nonempty } from "@openclaw/normalization-core/string-coerce";
import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import { traceChatReply } from "./gateway-request-trace.ts";
import { GatewaySessionRowEvents } from "./gateway-session-row-events.ts";

type RequestClient = {
  request<T>(method: string, params?: unknown, options?: GatewayProtocolRequestOptions): Promise<T>;
};

export class GatewayChatEvents {
  private readonly stream = new GatewayChatStreamProjection();
  private readonly rows = new GatewaySessionRowEvents();
  private readonly sequences = new Map<string, number>();
  private readonly projectedEvents = new WeakMap<EventFrame, EventFrame | null>();

  constructor(
    private readonly reconnect: (reason: string) => void,
    private readonly progress?: () => void,
  ) {}

  clear(): void {
    this.sequences.clear();
    this.stream.clear();
    this.rows.clear();
  }

  async request<T>(
    client: RequestClient,
    method: string,
    params?: unknown,
    options?: GatewayProtocolRequestOptions,
  ): Promise<T> {
    const runId = method === "chat.send" ? asNullableRecord(params)?.idempotencyKey : undefined;
    if (typeof runId === "string") {
      return this.send<T>(client, runId, params, options);
    }
    const result = await client.request<T>(method, params, options);
    if (method === "sessions.messages.unsubscribe") {
      const key = asNullableRecord(result)?.key;
      const request = asNullableRecord(params);
      const agentId =
        (typeof key === "string" ? parseAgentSessionKeyParts(key)?.agentId : undefined) ??
        request?.agentId ??
        (key === "global" && typeof request?.key === "string"
          ? parseAgentSessionKeyParts(request.key)?.agentId
          : undefined);
      this.stream.retire((stream) => {
        const streamAgentId =
          stream.agentId ?? parseAgentSessionKeyParts(stream.sessionKey)?.agentId;
        return stream.sessionKey === key && streamAgentId === agentId;
      });
    }
    return result;
  }

  private async send<T>(
    client: RequestClient,
    runId: string,
    params: unknown,
    options?: GatewayProtocolRequestOptions,
  ): Promise<T> {
    // A send aborted before it starts never reaches the Gateway, so it has no reply wait.
    if (options?.signal?.aborted) {
      return client.request<T>("chat.send", params, options);
    }
    traceChatReply(runId, "sent");
    try {
      const result = await client.request<T>("chat.send", params, options);
      // A resend can get the run's terminal result back instead of an admission, and a stop
      // command stops other runs (`runIds`) without starting one.
      const ack = asNullableRecord(result);
      traceChatReply(
        runId,
        ack?.status === "ok" || ack?.status === "completed"
          ? "final"
          : ack?.summary === "aborted" || (ack?.status === undefined && Array.isArray(ack?.runIds))
            ? "aborted"
            : ack?.status === "timeout" || ack?.status === "error"
              ? "error"
              : "accepted",
      );
      return result;
    } catch (error) {
      // A send the client cancelled was already settled as aborted by its request trace.
      traceChatReply(runId, "error");
      throw error;
    }
  }

  dispatch(event: EventFrame, listener?: (event: EventFrame) => void): void {
    const projected = this.project(event);
    if (projected) {
      listener?.(projected);
    }
  }

  private project(event: EventFrame): EventFrame | null {
    if (
      event.event !== "chat" &&
      event.event !== "sessions.changed" &&
      event.event !== "session.message"
    ) {
      return event;
    }
    if (this.projectedEvents.has(event)) {
      return this.projectedEvents.get(event) ?? null;
    }
    const result = event.event === "chat" ? this.stream.project(event) : this.rows.project(event);
    const projected = result.missingBaseline ? null : result.event;
    const chat = projected?.event === "chat" ? asNullableRecord(projected.payload) : null;
    if (
      typeof chat?.runId === "string" &&
      (chat.state === "delta" ||
        chat.state === "final" ||
        chat.state === "error" ||
        chat.state === "aborted")
    ) {
      const { seq, deltaText, sessionKey, agentId } = chat;
      if (
        chat.state === "delta" &&
        chat.runId &&
        nonempty(sessionKey) &&
        (agentId === undefined || nonempty(agentId)) &&
        asNullableRecord(chat.message)?.role === "assistant" &&
        typeof deltaText === "string" &&
        (deltaText || chat.replace === true) &&
        typeof seq === "number" &&
        Number.isSafeInteger(seq)
      ) {
        const key = JSON.stringify([sessionKey, agentId, chat.runId]);
        if (seq > (this.sequences.get(key) ?? -1)) {
          this.sequences.set(key, seq);
          if (this.sequences.size > 32) {
            this.sequences.delete(this.sequences.keys().next().value!);
          }
          this.progress?.();
        }
      }
      traceChatReply(chat.runId, chat.state);
    }
    if (result.missingBaseline) {
      this.reconnect(
        event.event === "chat" ? "chat stream baseline missing" : "session row baseline missing",
      );
    }
    this.projectedEvents.set(event, projected);
    return projected;
  }
}
