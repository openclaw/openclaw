import type { GatewayEventFrame } from "../api/gateway.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import { createSidebarNarrationState } from "./app-sidebar-narration-state.ts";
import {
  createSidebarNarrationSubscriptions,
  type SidebarNarrationSyncInput,
} from "./app-sidebar-narration-subscriptions.ts";
import type { SidebarNarration } from "./app-sidebar-session-narration.ts";
import { sidebarNarrationPayload } from "./app-sidebar-session-types.ts";

type NarrationInput = SidebarNarrationSyncInput & { source: SessionCapability };
type NarrationScope = {
  key: string;
  runId: string;
  startedAt: number | undefined;
  agentId: string;
  source: SessionCapability;
  scope: NonNullable<ReturnType<SessionCapability["captureConnectionScope"]>>;
};

export function createSidebarNarrationLoader(readInput: () => NarrationInput | null) {
  let narration: SidebarNarration | null = null;
  let pendingLoad: Promise<SidebarNarration | null> | null = null;
  let active = false;
  let firstEvents: (NarrationScope & { event: GatewayEventFrame })[] = [];
  const visibleScopes = new Map<string, NarrationScope>();
  const subscriptions = createSidebarNarrationSubscriptions((key) => {
    state.clearLine(key);
    visibleScopes.delete(key);
    firstEvents = firstEvents.filter((pending) => pending.key !== key);
  });

  const state = createSidebarNarrationState(subscriptions);

  function handleEvent(event: GatewayEventFrame): void {
    if (narration) {
      narration.handleEvent(event);
      return;
    }
    if (!active || document.hidden) {
      return;
    }
    const payload = sidebarNarrationPayload(event);
    const key = subscriptions.matchingDesiredKey(payload?.sessionKey, payload?.agentId);
    const runId = payload?.runId;
    if (!key || typeof runId !== "string") {
      return;
    }
    const input = readInput();
    const scope = input?.source.captureConnectionScope();
    const row = input?.rows.find((candidate) => candidate.key === key && candidate.hasActiveRun);
    if (
      !input?.enabled ||
      !input.connected ||
      !subscriptions.matchesInput(input) ||
      !scope ||
      !row ||
      (row.activeRunIds?.length && !row.activeRunIds.includes(runId))
    ) {
      return;
    }
    const previous = visibleScopes.get(key);
    if (previous && !currentScope(input, previous)) {
      state.clearLine(key);
      visibleScopes.delete(key);
    }
    const receipt = {
      key,
      runId,
      startedAt: row.startedAt,
      agentId: input.agentId,
      source: input.source,
      scope,
    };
    state.handleEvent(event);
    if (state.read().runIds.get(key) === runId) {
      visibleScopes.set(key, receipt);
    }
    if (pendingLoad) {
      // Keep a short ordered tail only while presentation is actually loading.
      if (firstEvents.length === 32) {
        firstEvents.shift();
      }
      firstEvents.push({ ...receipt, event });
    }
  }

  function currentScope(
    input: NarrationInput,
    { source, scope, agentId, key, runId, startedAt }: NarrationScope,
  ) {
    return (
      input.source === source &&
      input.agentId === agentId &&
      source.isConnectionScopeCurrent(scope) &&
      input.rows.some(
        (row) =>
          row.key === key &&
          row.hasActiveRun &&
          (row.activeRunIds?.length
            ? row.activeRunIds.includes(runId)
            : row.startedAt === startedAt),
      )
    );
  }

  function sync(): void {
    const input = active ? readInput() : null;
    if (input) {
      subscriptions.sync(input);
      for (const [key, receipt] of visibleScopes) {
        if (!currentScope(input, receipt)) {
          state.clearLine(key);
          visibleScopes.delete(key);
        }
      }
    }
  }

  function load(): SidebarNarration | Promise<SidebarNarration | null> {
    active = true;
    return (
      narration ??
      (pendingLoad ??= Promise.resolve()
        .then(() => {
          // The Gateway only sends targeted progress after subscribing. Start
          // transport before waiting on the optional presentation chunk.
          sync();
          return import("./app-sidebar-session-narration.ts");
        })
        .then((module) => {
          sync();
          const loaded = module.createSidebarNarration(subscriptions, state);
          const current = readInput();
          if (current) {
            for (const pending of firstEvents) {
              if (currentScope(current, pending)) {
                loaded.handleEvent(pending.event);
              }
            }
          }
          firstEvents.length = 0;
          visibleScopes.clear();
          return (narration = loaded);
        })
        .catch(() => {
          // Plain digests keep their scoped subscription; retry richer events on reactivation.
          pendingLoad = null;
          firstEvents.length = 0;
          return null;
        }))
    );
  }

  function disconnect(): void {
    active = false;
    visibleScopes.clear();
    firstEvents.length = 0;
    subscriptions.disconnect();
  }

  return { state, read: () => narration, load, sync, handleEvent, disconnect };
}
