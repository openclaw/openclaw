import { afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, ModelCatalogEntry } from "../../api/types.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import type { ChatHistoryResponse } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { createPageState } from "./chat-state-page.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import { applyChatCacheSnapshot, cacheChatSessionSnapshot } from "./session-message-cache.ts";
import type { ChatSessionSnapshot } from "./session-snapshot-contract.ts";

export const key = "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef";
export const initial = {
  key,
  agentId: "main",
  sessionId: "history-observation-session",
  kind: "direct",
  updatedAt: 10,
  label: "Initial session",
} satisfies GatewaySessionRow;
export const sibling = {
  ...initial,
  key: "agent:main:sibling",
  sessionId: "sibling",
  label: "Sibling",
};
const query = { ownerId: "ada", agentId: "main" };
export function history(row: GatewaySessionRow): ChatHistoryResponse {
  return {
    sessionInfo: row,
    sessionId: row.sessionId,
    messages: [{ role: "assistant", content: "Observed transcript", __openclaw: { seq: 1 } }],
  };
}

export function rebuildingHistoryError(method: string) {
  return new GatewayRequestError({
    code: "UNAVAILABLE",
    message: "session history is rebuilding; retry shortly",
    details: { method },
    retryable: true,
    retryAfterMs: 250,
  });
}

export function useHistoryObservationEnvironment() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", createStorageMock());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
}

export async function fixture(
  primary = initial,
  observeManaged = true,
  models: ModelCatalogEntry[] = [],
) {
  let managed = sessionsResult([primary, sibling], 10);
  let heldList: ReturnType<typeof createDeferred<ReturnType<typeof sessionsResult>>> | undefined;
  const reads: Array<{
    method: string;
    params: unknown;
    pending: ReturnType<typeof createDeferred<ChatHistoryResponse>>;
  }> = [];
  const client = createTestGatewayClient((method, params) => {
    if (method === "sessions.list") {
      return (params as { ownerId?: string }).ownerId
        ? (heldList?.promise ?? managed)
        : sessionsResult([primary, sibling], 10);
    }
    if (method === "models.list") {
      return { models };
    }
    if (method === "sessions.resolve") {
      return { ok: true, key, agentId: "main", displayName: "Observed session" };
    }
    if (method === "chat.history" || method === "chat.startup") {
      const pending = createDeferred<ChatHistoryResponse>();
      reads.push({ method, params, pending });
      return pending.promise;
    }
    return {};
  });
  const { gateway } = createGatewayHarness(client);
  const sessions = createTestSessionCapability(gateway);
  const capabilities = [sessions];
  const unsubscribe = observeManaged ? sessions.subscribeList(query, () => {}) : undefined;
  const context = { ...createInitializationContext(), sessions };
  const pageGateway = context.gateway;
  context.gateway = {
    ...pageGateway,
    ...gateway,
    get snapshot() {
      return { ...pageGateway.snapshot, ...gateway.snapshot };
    },
    subscribe(listener) {
      return gateway.subscribe((next) => listener({ ...pageGateway.snapshot, ...next }));
    },
  };
  const operations: Promise<unknown>[] = [];
  onTestFinished(async () => {
    heldList?.resolve(managed);
    for (const read of reads) {
      read.pending.resolve(history(initial));
    }
    await Promise.allSettled(operations);
    unsubscribe?.();
    capabilities.forEach((capability) => capability.dispose());
  });
  await sessions.refresh({ force: true, agentId: "main" });
  if (observeManaged) {
    await sessions.refreshList(query);
  }

  const makeState = (owner = sessions) => {
    const state = createPageState(
      { ...context, sessions: owner },
      { afterCommit: () => () => {} },
      document.createElement("div"),
    );
    state.client = client;
    state.connected = true;
    state.connectionEpoch = 1;
    state.sessionKey = key;
    state.sessionsResult = owner.state.result;
    state.sessionsResultAgentId = owner.state.agentId;
    return state;
  };
  const begin = (state: ReturnType<typeof makeState>, startup = false) => {
    const historyLoad = loadChatHistory(state, { deferBranches: true, startup });
    const settled = refreshPageChat(state, {
      historyLoad,
      awaitHistory: true,
      scheduleScroll: false,
    });
    operations.push(settled);
    return settled;
  };
  return {
    begin,
    capabilities,
    client,
    context,
    gateway,
    makeState,
    operations,
    reads,
    sessions,
    managedRow: () => sessions.listSnapshot(query).result?.sessions.find((row) => row.key === key),
    refreshManaged: (row: GatewaySessionRow) => {
      managed = sessionsResult([row, sibling], 30);
      const refresh = sessions.refreshList({ ...query, force: true });
      operations.push(refresh);
      return refresh;
    },
    holdManaged: () => {
      heldList = createDeferred<ReturnType<typeof sessionsResult>>();
      const refresh = sessions.refreshList({ ...query, force: true });
      operations.push(refresh);
      return { resolve: heldList.resolve, refresh };
    },
  };
}

export function seedCursor(state: ReturnType<Awaited<ReturnType<typeof fixture>>["makeState"]>) {
  const snapshot = {
    messages: [{ role: "assistant", content: "Cached transcript" }],
    sessionId: initial.sessionId,
    pagination: { hasMore: false },
    deltaCursor: "cursor-observation",
  } satisfies ChatSessionSnapshot;
  applyChatCacheSnapshot(state, snapshot);
  cacheChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: key }, snapshot);
}
