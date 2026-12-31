import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import type { GatewayClient } from "../gateway/client.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { sleep } from "../utils/sleep.js";
import type { TuiHistoryRequest, TuiRequestScope } from "./tui-backend.js";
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

export function historyRetryAfterMs(err: unknown): number | undefined {
  if (err instanceof GatewayClientRequestTimeoutError && err.method === "chat.history") {
    return 0;
  }
  return isRetryableStartupUnavailable(err) ? (err.retryAfterMs ?? 0) : undefined;
}

export function isLegacyParameterError(err: unknown, method: string, parameter: string): boolean {
  if (!(err instanceof GatewayClientRequestError) || err.gatewayCode !== "INVALID_REQUEST") {
    return false;
  }
  const message = err.message.toLowerCase();
  return message.includes(`invalid ${method} params`) && message.includes(parameter);
}

export class GatewayChatRequests {
  private readonly lifetime = new AbortController();
  private readonly pendingWrites = new Set<TuiRequestScope & { controller: AbortController }>();
  private startupHistoryRetry?: { sessionKey: string; agentId?: string; at: number };

  constructor(private readonly client: Pick<GatewayClient, "request">) {}

  signalFor(caller?: AbortSignal): AbortSignal {
    const { signal } = this.lifetime;
    return caller ? AbortSignal.any([signal, caller]) : signal;
  }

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
    const signal = this.signalFor(pending.controller.signal);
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
      if (!(err instanceof GatewayClientRequestError) || err.gatewayCode !== "FORBIDDEN") {
        throw err;
      }
      return { ...(await this.abortChat(opts)), turnOnly: true as const };
    }
  }

  async loadHistory({ signal: caller, recovery, ...opts }: TuiHistoryRequest) {
    const signal = this.signalFor(caller);
    const history = await this.requestHistory(opts, signal, recovery);
    const sessionId = readStringField(asOptionalRecord(history), "sessionId");
    return await loadFullTextForCappedHistory(
      history,
      async (messageId) =>
        await this.client.request(
          "chat.message.get",
          {
            sessionKey: opts.sessionKey,
            ...(opts.agentId ? { agentId: opts.agentId } : {}),
            ...(sessionId ? { sessionId } : {}),
            messageId,
          },
          { signal },
        ),
      signal,
    );
  }

  private async requestHistory(opts: TuiHistoryRequest, signal: AbortSignal, recovery?: boolean) {
    const deadline = performance.now() + STARTUP_CHAT_HISTORY_RETRY_TIMEOUT_MS;
    const retry = this.startupHistoryRetry;
    if (retry && retry.sessionKey === opts.sessionKey && retry.agentId === opts.agentId) {
      const remaining = Math.ceil(retry.at - performance.now());
      if (remaining > 0) {
        await sleep(remaining, signal);
      }
    }
    for (;;) {
      signal.throwIfAborted();
      try {
        return await this.client.request("chat.history", opts, { signal });
      } catch (err) {
        if (recovery || !isRetryableStartupUnavailable(err)) {
          throw err;
        }
        const delay = Math.max(err.retryAfterMs ?? STARTUP_CHAT_HISTORY_DEFAULT_RETRY_MS, 100);
        if (delay > STARTUP_CHAT_HISTORY_MAX_RETRY_MS || performance.now() + delay > deadline) {
          throw err;
        }
        if (err.retryAfterMs !== undefined && err.retryAfterMs > 0 && !signal.aborted) {
          this.startupHistoryRetry = {
            sessionKey: opts.sessionKey,
            agentId: opts.agentId,
            at: performance.now() + err.retryAfterMs,
          };
        }
        await sleep(delay, signal);
      }
    }
  }
}
