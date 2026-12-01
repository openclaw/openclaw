import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import type { GatewayClient } from "../gateway/client.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { sleep } from "../utils/sleep.js";
import type { TuiRequestScope } from "./tui-backend.js";
import { loadFullTextForCappedHistory } from "./tui-history-full-text.js";

type WriteRequest = <T>(method: string, params: unknown) => Promise<T>;

const STARTUP_CHAT_HISTORY_RETRY_TIMEOUT_MS = 60_000;
const STARTUP_CHAT_HISTORY_DEFAULT_RETRY_MS = 500;
const STARTUP_CHAT_HISTORY_MAX_RETRY_MS = 5_000;

function isRetryableStartupUnavailable(err: unknown): err is GatewayClientRequestError {
  if (!(err instanceof GatewayClientRequestError)) {
    return false;
  }
  if (err.gatewayCode !== "UNAVAILABLE" || !err.retryable) {
    return false;
  }
  const details = err.details;
  if (!details || typeof details !== "object") {
    return true;
  }
  const detailMethod = "method" in details ? details.method : undefined;
  return typeof detailMethod !== "string" || detailMethod === "chat.history";
}

function resolveStartupRetryDelayMs(err: GatewayClientRequestError): number {
  const retryAfterMs =
    typeof err.retryAfterMs === "number" ? err.retryAfterMs : STARTUP_CHAT_HISTORY_DEFAULT_RETRY_MS;
  return Math.min(Math.max(retryAfterMs, 100), STARTUP_CHAT_HISTORY_MAX_RETRY_MS);
}

export function isLegacyParameterError(err: unknown, method: string, parameter: string): boolean {
  if (!(err instanceof GatewayClientRequestError) || err.gatewayCode !== "INVALID_REQUEST") {
    return false;
  }
  const message = err.message.toLowerCase();
  return message.includes(`invalid ${method} params`) && message.includes(parameter);
}

/** Owns interactive request cancellation and startup admission lifetimes. */
export class GatewayChatRequests {
  private readonly lifetime = new AbortController();
  private readonly pendingWrites = new Set<TuiRequestScope & { controller: AbortController }>();
  readonly signal = this.lifetime.signal;

  constructor(private readonly client: Pick<GatewayClient, "request">) {}

  stop(): void {
    this.lifetime.abort();
  }

  cancelPending(scope: TuiRequestScope): void {
    const agentId = scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId;
    for (const pending of this.pendingWrites) {
      if (
        pending.sessionKey === scope.sessionKey &&
        pending.agentId === agentId &&
        (!scope.runId || pending.runId === scope.runId)
      ) {
        pending.controller.abort();
      }
    }
  }

  async write<T>(
    scope: TuiRequestScope,
    operation: (request: WriteRequest) => Promise<T>,
  ): Promise<T> {
    const pending = {
      ...scope,
      agentId: scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId,
      controller: new AbortController(),
    };
    const signal = AbortSignal.any([this.signal, pending.controller.signal]);
    const deadline = performance.now() + GATEWAY_STARTUP_ADMISSION_WAIT_MS;
    this.pendingWrites.add(pending);
    try {
      return await operation(<R>(method: string, params: unknown) => {
        signal.throwIfAborted();
        const timeoutMs = deadline - performance.now();
        if (timeoutMs <= 0) {
          throw new GatewayClientRequestTimeoutError({
            method,
            timeoutMs: GATEWAY_STARTUP_ADMISSION_WAIT_MS,
            requestSent: false,
          });
        }
        return this.client.request<R>(method, params, {
          timeoutMs,
          signal,
          retainSentResultOnAbort: true,
        });
      });
    } finally {
      this.pendingWrites.delete(pending);
    }
  }

  async abortChat(opts: TuiRequestScope) {
    this.cancelPending(opts);
    const params = {
      sessionKey: opts.sessionKey,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      ...(opts.runId ? { runId: opts.runId } : {}),
    };
    try {
      return await this.client.request<{
        ok: boolean;
        aborted: boolean;
        runIds?: string[];
      }>("chat.abort", opts.runId ? params : { ...params, preserveSideRuns: true });
    } catch (err) {
      // Protocol v4 peers reject unknown fields. Keep their shipped abort shape.
      if (opts.runId || !isLegacyParameterError(err, "chat.abort", "preservesideruns")) {
        throw err;
      }
      return await this.client.request<{
        ok: boolean;
        aborted: boolean;
        runIds?: string[];
      }>("chat.abort", params);
    }
  }

  async abortSession(opts: { sessionKey: string; agentId?: string }) {
    this.cancelPending(opts);
    try {
      const result = await this.client.request<{ abortedRunId?: string | null; status?: string }>(
        "sessions.abort",
        // As in the Control UI: Stop all also retires the session's MCP runtime.
        {
          key: opts.sessionKey,
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          clearQueued: true,
        },
      );
      return {
        ok: true,
        aborted: result.status === "aborted",
        runIds: result.abortedRunId ? [result.abortedRunId] : [],
      };
    } catch (err) {
      // FORBIDDEN: this caller may not manage the session (missing write scope, or an
      // invited member who is not its creator or an admin) but may still stop their own turn.
      if (!(err instanceof GatewayClientRequestError) || err.gatewayCode !== "FORBIDDEN") {
        throw err;
      }
      return { ...(await this.abortChat(opts)), turnOnly: true as const };
    }
  }

  async loadHistory(opts: { sessionKey: string; agentId?: string; limit?: number }) {
    const history = await this.requestHistory(opts);
    const sessionId = readStringField(asOptionalRecord(history), "sessionId");
    return await loadFullTextForCappedHistory(
      history,
      async (messageId) =>
        await this.client.request("chat.message.get", {
          sessionKey: opts.sessionKey,
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(sessionId ? { sessionId } : {}),
          messageId,
        }),
      this.signal,
    );
  }

  private async requestHistory(opts: { sessionKey: string; agentId?: string; limit?: number }) {
    const deadline = performance.now() + STARTUP_CHAT_HISTORY_RETRY_TIMEOUT_MS;
    for (;;) {
      this.signal.throwIfAborted();
      try {
        return await this.client.request("chat.history", {
          sessionKey: opts.sessionKey,
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          limit: opts.limit,
        });
      } catch (err) {
        if (performance.now() >= deadline || !isRetryableStartupUnavailable(err)) {
          throw err;
        }
        await sleep(resolveStartupRetryDelayMs(err), this.signal);
      }
    }
  }
}
