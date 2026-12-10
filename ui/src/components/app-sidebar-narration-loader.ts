import type { GatewayEventFrame } from "../api/gateway.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import {
  createSidebarNarrationSubscriptions,
  type SidebarNarrationSyncInput,
} from "./app-sidebar-narration-subscriptions.ts";
import type { SidebarNarration } from "./app-sidebar-session-narration.ts";
import { sidebarNarrationPayload } from "./app-sidebar-session-types.ts";

type NarrationInput = SidebarNarrationSyncInput & { source: SessionCapability };
type PendingNarration = {
  event: GatewayEventFrame;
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
  let firstEvents: PendingNarration[] = [];
  const subscriptions = createSidebarNarrationSubscriptions((key) => {
    narration?.clearLine(key);
    firstEvents = firstEvents.filter((pending) => pending.key !== key);
  });

  function handleEvent(event: GatewayEventFrame): void {
    if (narration) {
      narration.handleEvent(event);
      return;
    }
    if (!pendingLoad || document.hidden) {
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
      !input ||
      !scope ||
      !row ||
      (row.activeRunIds?.length && !row.activeRunIds.includes(runId))
    ) {
      return;
    }
    // Keep only a short ordered tail during the first import, never a session event history.
    if (firstEvents.length === 32) {
      firstEvents.shift();
    }
    firstEvents.push({
      event,
      key,
      runId,
      startedAt: row.startedAt,
      agentId: input.agentId,
      source: input.source,
      scope,
    });
  }

  function sync(): void {
    const input = pendingLoad ? readInput() : null;
    if (input) {
      subscriptions.sync(input);
    }
  }

  function load(): SidebarNarration | Promise<SidebarNarration | null> {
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
          const loaded = module.createSidebarNarration(subscriptions);
          const current = readInput();
          if (current) {
            subscriptions.sync(current);
            for (const { event, source, scope, agentId, key, runId, startedAt } of firstEvents) {
              if (
                current.source === source &&
                current.agentId === agentId &&
                source.isConnectionScopeCurrent(scope) &&
                current.rows.some(
                  (row) =>
                    row.key === key &&
                    row.hasActiveRun &&
                    (row.activeRunIds?.length
                      ? row.activeRunIds.includes(runId)
                      : row.startedAt === startedAt),
                )
              ) {
                loaded.handleEvent(event);
              }
            }
          }
          firstEvents.length = 0;
          return (narration = loaded);
        })
        .catch(() => {
          // Optional row decoration degrades until the next live-activity activation.
          pendingLoad = null;
          disconnect();
          return null;
        }))
    );
  }

  function disconnect(): void {
    firstEvents.length = 0;
    subscriptions.disconnect();
  }

  return { read: () => narration, load, sync, handleEvent, disconnect };
}
