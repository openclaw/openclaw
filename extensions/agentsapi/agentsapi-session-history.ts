import { setTimeout as delay } from "node:timers/promises";
import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { racePromiseWithAbortSignal, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  isAgentsApiTerminalTurn,
  type AgentsApiClient,
  type AgentsApiItem,
} from "./agentsapi-client.js";

export function createAgentsApiSessionHistory(options: {
  config?: OpenClawConfig;
  sessionId: string;
  cleanupClient: AgentsApiClient;
  getBaselineTurnId: () => string | undefined;
  coordinatorTurnIds: ReadonlySet<string>;
  priorInputItemIds: ReadonlySet<string>;
  readAdmittedTurns: (client: AgentsApiClient, signal: AbortSignal) => Promise<Turn[]>;
  rememberItemTurn: (itemId: string, turnId: string) => void;
  observeInputItems: (items: Set<string>) => void;
  callbacks: {
    onReconcile?: (turn: Turn, items: AgentsApiItem[]) => Promise<void>;
    onReconcileHistory?: (entries: Array<{ turn: Turn; items: AgentsApiItem[] }>) => Promise<void>;
    onUsageError?: (error: unknown) => void;
  };
}) {
  const {
    sessionId,
    cleanupClient,
    coordinatorTurnIds,
    priorInputItemIds,
    readAdmittedTurns,
    rememberItemTurn,
  } = options;
  const readItemsByTurn = async (readClient: AgentsApiClient, readSignal: AbortSignal) => {
    const savedItems = await readClient.items(sessionId, undefined, readSignal);
    readSignal.throwIfAborted();
    const itemsByTurn = new Map<string, AgentsApiItem[]>();
    for (const item of savedItems) {
      if (!item.turn_id) {
        continue;
      }
      const items = itemsByTurn.get(item.turn_id) ?? [];
      items.push(item);
      itemsByTurn.set(item.turn_id, items);
    }
    return itemsByTurn;
  };
  const readSavedState = async (readClient: AgentsApiClient, readSignal: AbortSignal) => {
    const turns = await readAdmittedTurns(readClient, readSignal);
    const entries: Array<{ turn: Turn; items: AgentsApiItem[] }> = [];
    const inputItems = new Set<string>();
    const itemsByTurn = turns.length
      ? await readItemsByTurn(readClient, readSignal)
      : new Map<string, AgentsApiItem[]>();
    for (const turn of turns) {
      const items = itemsByTurn.get(turn.id) ?? [];
      for (const item of items) {
        rememberItemTurn(item.id, turn.id);
        if (item.type === "message" && item.role === "user" && !priorInputItemIds.has(item.id)) {
          inputItems.add(item.id);
        }
      }
      entries.push({ turn, items });
    }
    options.observeInputItems(inputItems);
    return { turns, entries };
  };
  const projectSavedState = async (
    entries: Array<{ turn: Turn; items: AgentsApiItem[] }>,
    readSignal: AbortSignal,
  ) => {
    for (const { turn, items } of entries) {
      readSignal.throwIfAborted();
      await options.callbacks.onReconcile?.(turn, items);
      readSignal.throwIfAborted();
    }
  };
  const reconcilePriorHistory = async (readClient: AgentsApiClient, signal: AbortSignal) => {
    if (!options.getBaselineTurnId() || !options.callbacks.onReconcileHistory) {
      return;
    }
    const readSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        resolveTimeoutMs("plugin.agentsapi.prior-history", 30_000, options.config),
      ),
    ]);
    const turns = await readClient.turns(sessionId, readSignal);
    readSignal.throwIfAborted();
    const baselineIndex = turns.findIndex((turn) => turn.id === options.getBaselineTurnId());
    if (baselineIndex < 0) {
      throw new Error("Agents API historical reconciliation lost its baseline turn");
    }
    const priorTurns = turns
      .slice(0, baselineIndex + 1)
      .filter((turn) => isAgentsApiTerminalTurn(turn.status));
    if (!priorTurns.length) {
      return;
    }
    const itemsByTurn = await readItemsByTurn(readClient, readSignal);
    await options.callbacks.onReconcileHistory(
      priorTurns.map((turn) => ({
        turn,
        items: itemsByTurn.get(turn.id) ?? [],
      })),
    );
    readSignal.throwIfAborted();
  };
  const readUsageTurns = async (signal: AbortSignal) => {
    const usageSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(resolveTimeoutMs("plugin.agentsapi.usage-read", 5_000, options.config)),
    ]);
    const turns = new Map<string, Turn>();
    try {
      while (true) {
        const saved = await racePromiseWithAbortSignal(
          () => cleanupClient.turns(sessionId, usageSignal, options.getBaselineTurnId()),
          usageSignal,
        );
        for (const turn of saved) {
          if (turn.usage || !turns.get(turn.id)?.usage) {
            turns.set(turn.id, turn);
          }
        }
        if (
          turns.size &&
          [...coordinatorTurnIds].every((id) => turns.has(id)) &&
          [...turns.values()].every((turn) => turn.usage !== null)
        ) {
          break;
        }
        await delay(500, undefined, { signal: usageSignal });
      }
    } catch (error) {
      if (!usageSignal.aborted) {
        options.callbacks.onUsageError?.(error);
      }
    }
    return [...turns.values()];
  };

  return {
    readSavedState,
    projectSavedState,
    reconcilePriorHistory,
    readUsageTurns,
  };
}

export async function waitForAgentsApiEventOrRecovery<T>(
  nextEvent: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  const refresh = new AbortController();
  try {
    return await Promise.race([
      nextEvent,
      delay(1_000, undefined, { signal: AbortSignal.any([signal, refresh.signal]) }),
    ]);
  } finally {
    refresh.abort();
  }
}
