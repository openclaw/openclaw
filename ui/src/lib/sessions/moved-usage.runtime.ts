import {
  addCostUsageTotals,
  createEmptyCostUsageTotals,
} from "../../../../src/infra/session-cost-usage-totals.js";
import type { SessionUsageEntry, SessionsUsageResult } from "../../../../src/shared/usage-types.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { areUiSessionKeysEquivalent } from "./session-key.ts";
import type { SessionRequestClient } from "./session-types.ts";

export async function readMovedUsage(
  client: SessionRequestClient,
  target: { agentId?: string; sessionId?: string },
  source: NonNullable<GatewaySessionRow["forkSource"]> & { runId: string },
  own: SessionUsageEntry["usage"] | undefined,
  read: (key: string, throughMovedRunId: string) => Promise<SessionsUsageResult>,
  signal: AbortSignal,
) {
  const seen = new Set([target.sessionId]);
  const usage = createEmptyCostUsageTotals();
  let partial = !own;
  let measured = Boolean(own);
  if (own) {
    addCostUsageTotals(usage, own);
  }
  const unavailable = (error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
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
    const [response, description] = await Promise.all([
      read(key, throughMovedRunId).catch(unavailable),
      client
        .request<{ session: GatewaySessionRow | null }>(
          "sessions.describe",
          { key, agentId: target.agentId },
          { signal },
        )
        .catch(unavailable),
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
      partial = true;
      break;
    }
    partial ||= Boolean(response?.partial || row?.computing || !row?.usage);
    next =
      session.movedRunId && session.forkSource
        ? { ...session.forkSource, runId: session.movedRunId }
        : undefined;
    partial ||= Boolean(session.movedRunId && !next);
  }
  return { usage: measured ? usage : undefined, partial };
}
