import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  addCostUsageTotals,
  createEmptyCostUsageTotals,
} from "../../../../src/infra/session-cost-usage-totals.js";
import type { SessionUsageEntry, SessionsUsageResult } from "../../../../src/shared/usage-types.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { isRetryableGatewayReadError } from "../gateway-errors.ts";
import { areUiSessionKeysEquivalent } from "./session-key.ts";
import { parseSessionChangedEvent } from "./session-row-reconcile.ts";
import type { SessionRequestClient } from "./session-types.ts";

export async function readMovedUsage(
  client: SessionRequestClient,
  target: { agentId?: string; sessionId?: string },
  source: NonNullable<GatewaySessionRow["forkSource"]> & { runId: string },
  own: SessionUsageEntry["usage"] | undefined,
  read: (key: string, throughMovedRunId: string) => Promise<SessionsUsageResult>,
  signal: AbortSignal,
  watch: (matches: (event: GatewayEventFrame) => boolean) => void,
) {
  const seen = new Set([target.sessionId]);
  const earlier = new Map<string, typeof source>();
  const usage = createEmptyCostUsageTotals();
  let partial = !own;
  let settling = false;
  let measured = Boolean(own);
  if (own) {
    addCostUsageTotals(usage, own);
  }
  let retryAfterMs: number | undefined;
  const unavailable = (method: string) => (error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    if (isRetryableGatewayReadError(error, method)) {
      const hint = error instanceof GatewayProtocolRequestError ? error.retryAfterMs : undefined;
      retryAfterMs = Math.max(retryAfterMs ?? 0, hint ?? 0);
    }
    return undefined;
  };
  let next: typeof source | undefined = source;
  while (next && !seen.has(next.sessionId)) {
    signal.throwIfAborted();
    const key: string = next.sessionKey;
    const sessionId: string = next.sessionId;
    const throughMovedRunId: string = next.runId;
    seen.add(sessionId);
    if (next !== source) {
      if (!earlier.size) {
        watch(matchesEarlier);
      }
      earlier.set(sessionId, next);
    }
    const [response, description] = await Promise.all([
      read(key, throughMovedRunId).catch(unavailable("sessions.usage")),
      client
        .request<{ session: GatewaySessionRow | null }>(
          "sessions.describe",
          { key, agentId: target.agentId },
          { signal },
        )
        .catch(unavailable("sessions.describe")),
    ]);
    signal.throwIfAborted();
    const session = description?.session;
    const row = response?.sessions.find(
      (item) => item.sessionId === sessionId && areUiSessionKeysEquivalent(item.key, key),
    );
    if (row?.usage) {
      addCostUsageTotals(usage, row.usage);
      measured = true;
    }
    if (
      !session ||
      session.sessionId !== sessionId ||
      !areUiSessionKeysEquivalent(session.key, key)
    ) {
      earlier.delete(sessionId);
      partial = true;
      break;
    }
    const incomplete = Boolean(
      response?.partial || (response?.cacheStatus?.status ?? "fresh") !== "fresh",
    );
    partial ||= incomplete || Boolean(row?.computing) || !row?.usage;
    if (!session.activeRunIds?.includes(throughMovedRunId)) {
      const transient = incomplete && response?.partial?.reason !== "aggregate-boundary";
      settling ||= row?.computing || transient || (response?.cacheStatus?.pendingFiles ?? 0) > 0;
      if (!row?.computing) {
        earlier.delete(sessionId);
      }
    }
    next =
      session.movedRunId && session.forkSource
        ? { ...session.forkSource, runId: session.movedRunId }
        : undefined;
    partial ||= Boolean(session.movedRunId && !next);
  }
  function matchesEarlier({ event, payload }: GatewayEventFrame) {
    if (event !== "session.message" && event !== "sessions.changed") {
      return false;
    }
    const parsed = parseSessionChangedEvent(payload);
    if (!parsed) {
      return false;
    }
    const [row, envelope] = parsed;
    const run = row.sessionId && earlier.get(row.sessionId);
    if (
      !run ||
      !areUiSessionKeysEquivalent(row.key, run.sessionKey) ||
      (target.agentId && row.agentId && row.agentId !== target.agentId)
    ) {
      return false;
    }
    const terminal = envelope.phase === "end" || envelope.phase === "error";
    const message = event === "session.message" || envelope.phase === "message";
    const role = asOptionalRecord(envelope.message)?.role;
    return Boolean(
      (terminal || (message && (!role || role === "assistant"))) &&
      (row.runId === run.runId ||
        row.clientRunId === run.runId ||
        (!row.runId && message && row.activeRunIds?.includes(run.runId))),
    );
  }
  return {
    usage: measured ? usage : undefined,
    partial,
    settling,
    retryAfterMs,
    watching: earlier.size > 0,
  };
}
