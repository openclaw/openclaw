import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "../../packages/gateway-client/src/timeouts.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import type { GatewayClient } from "../gateway/client.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { sleep } from "../utils/sleep.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import type { TuiHistoryRequest, TuiRequestScope } from "./tui-backend.js";
import { loadFullTextForCappedHistory } from "./tui-history-full-text.js";

type WriteRequest = <T>(method: string, params: unknown) => Promise<T>;

const STARTUP_CHAT_HISTORY_RETRY_TIMEOUT_MS = 60_000;
const STARTUP_CHAT_HISTORY_DEFAULT_RETRY_MS = 500;

function requestAgentId({ agentId, sessionKey }: TuiRequestScope) {
  return agentId ?? parseAgentSessionKey(sessionKey)?.agentId;
}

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
  private readonly historyRetryAt = new Map<string, number>();

  constructor(private readonly client: Pick<GatewayClient, "request">) {}

  signalFor(caller?: AbortSignal): AbortSignal {
    const { signal } = this.lifetime;
    return caller ? AbortSignal.any([signal, caller]) : signal;
  }

  stop(): void {
    this.lifetime.abort();
  }

  cancelPending(scope: TuiRequestScope): void {
    const agentId = requestAgentId(scope);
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
    generation?: AbortSignal,
  ): Promise<T> {
    const pending = {
      ...scope,
      agentId: requestAgentId(scope),
      controller: new AbortController(),
    };
    const signal = AbortSignal.any([this.signalFor(generation), pending.controller.signal]);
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
    const started = performance.now();
    const deadline = started + STARTUP_CHAT_HISTORY_RETRY_TIMEOUT_MS;
    for (const [chat, expiresAt] of this.historyRetryAt) {
      if (expiresAt <= started) {
        this.historyRetryAt.delete(chat);
      }
    }
    const key = JSON.stringify([requestAgentId(opts), opts.sessionKey]);
    const rememberRetryHint = (retryAfterMs: number) => {
      if (retryAfterMs > 0 && !signal.aborted) {
        const at = performance.now() + resolveSafeTimeoutDelayMs(retryAfterMs);
        this.historyRetryAt.set(key, Math.max(at, this.historyRetryAt.get(key) ?? 0));
      }
    };
    for (;;) {
      signal.throwIfAborted();
      const now = performance.now();
      const budget = Math.floor(deadline - now);
      const remaining = Math.max(0, Math.ceil((this.historyRetryAt.get(key) ?? now) - now));
      if (remaining >= budget) {
        throw new GatewayClientRequestError({
          code: "UNAVAILABLE",
          message: "History retry exceeds the refresh window",
          retryable: true,
          retryAfterMs: remaining,
          details: { method: "chat.history" },
        });
      }
      if (remaining > 0) {
        await sleep(remaining, signal);
        continue;
      }
      try {
        return await this.client.request("chat.history", opts, {
          signal,
          timeoutMs: Math.min(DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, budget),
          onStartupRetryHint: rememberRetryHint,
        });
      } catch (err) {
        if (!isRetryableStartupUnavailable(err)) {
          throw err;
        }
        rememberRetryHint(err.retryAfterMs ?? 0);
        const delay = Math.max(err.retryAfterMs ?? STARTUP_CHAT_HISTORY_DEFAULT_RETRY_MS, 100);
        if (recovery || performance.now() + delay >= deadline) {
          throw err;
        }
        await sleep(delay, signal);
      }
    }
  }
}
