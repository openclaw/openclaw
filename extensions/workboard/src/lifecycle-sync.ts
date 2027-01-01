import { AsyncResource } from "node:async_hooks";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from "openclaw/plugin-sdk/agent-lifecycle";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import {
  cleanupWorkboardCardWorktree,
  isWorkboardWorktreeCleanupCandidate,
  type WorkboardWorktreeCleanupRuntime,
} from "./dispatcher-workspace.js";
import { isWorkboardCardStarting } from "./dispatcher.js";
import {
  workboardCardMatchesLifecycleLink,
  workboardCardSessionLookupKey,
} from "./session-link.js";
import { cardRunId, cardSessionKey, latestRunningAttempt } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

const WORKBOARD_LIFECYCLE_SWEEP_MS = 60_000;
const WORKBOARD_STALE_SESSION_MS = 30 * 60 * 1000;
const WORKBOARD_SESSION_LOOKUP_LIMIT = 2;
const WORKBOARD_WORKTREE_CLEANUP_SWEEP_LIMIT = 32;
const workboardLifecycleGatewayState = resolveGlobalSingleton<{
  ready: boolean;
  abortSignal?: AbortSignal;
  onRunSettled?: WorkboardRunSettledHandler;
}>(
  Symbol.for("openclaw.workboard.lifecycleGatewayState"),
  () => ({ ready: false }),
  (state) => {
    state.ready = false;
    state.abortSignal = undefined;
    state.onRunSettled = undefined;
  },
);

type WorkboardLifecycleSync = Parameters<WorkboardStore["syncLifecycle"]>[1];
type WorkboardLifecycleObservation = Partial<
  Pick<WorkboardLifecycleSync, "sourceUpdatedAt" | "stale">
> & {
  state: keyof typeof LIFECYCLE_TARGETS;
};

type WorkboardLifecycleSession = {
  key: string;
  updatedAt?: number;
  status?: "running" | "done" | "failed" | "killed" | "timeout";
  hasActiveRun?: boolean;
  abortedLastRun?: boolean;
};

type WorkboardLifecycleSessionSnapshot = {
  sessions: WorkboardLifecycleSession[];
  complete: boolean;
};

function sessionProvesPreparedAcceptance(session: WorkboardLifecycleSession): boolean {
  return (
    session.hasActiveRun === true ||
    session.status === "done" ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  );
}

type WorkboardLifecycleSweep = {
  agentIds?: Promise<string[]>;
};

type WorkboardLifecycleSessionReadOptions = {
  sessionKey: string;
  sweep?: WorkboardLifecycleSweep;
  isCurrent?: () => boolean;
};

type WorkboardLifecycleSessionReader = (
  options: WorkboardLifecycleSessionReadOptions,
) => Promise<WorkboardLifecycleSessionSnapshot>;

type WorkboardLifecycleMatchHandler = (input: {
  cards: readonly WorkboardCard[];
  sessionKey?: string;
}) => Promise<void>;

type WorkboardRunEvent = Parameters<
  Parameters<OpenClawPluginApi["agent"]["events"]["registerAgentEventSubscription"]>[0]["handle"]
>[0];
type WorkboardRunSettledHandler = (event: WorkboardRunEvent) => Promise<void>;

type WorkboardLifecycleService = OpenClawPluginService & {
  stop: () => void;
  onGatewayStart: (abortSignal?: AbortSignal) => void;
  onGatewayStop: () => void;
  onRunSettled: WorkboardRunSettledHandler;
};

function needsWorkboardLifecycleReconciliation(card: WorkboardCard, now: number): boolean {
  if (card.metadata?.archivedAt) {
    return false;
  }
  const claim = card.metadata?.claim;
  const settled = card.status === "review" || card.status === "blocked" || card.status === "done";
  return Boolean(
    (!settled && (card.sessionKey || card.runId || card.execution)) ||
    card.status === "running" ||
    card.execution?.status === "running" ||
    latestRunningAttempt(card) ||
    card.metadata?.automation?.launch?.phase === "prepared" ||
    (claim && (!claim.expiresAt || claim.expiresAt > now)) ||
    card.metadata?.stale,
  );
}

const LIFECYCLE_TARGETS = {
  running: { targetStatus: "running", executionStatus: "running" },
  succeeded: { targetStatus: "review", executionStatus: "review" },
  turnEnded: { targetStatus: "review", executionStatus: "review", turnEnded: true },
  failed: { targetStatus: "blocked", executionStatus: "blocked" },
  idle: { targetStatus: undefined, executionStatus: "idle" },
  stale: { targetStatus: "running", executionStatus: "running" },
} as const satisfies Record<
  string,
  Pick<WorkboardLifecycleSync, "targetStatus" | "executionStatus" | "turnEnded">
>;

async function syncWorkboardLifecycleEvent(params: {
  store: WorkboardStore;
  source: { sessionKey?: string; runId?: string };
  observation: WorkboardLifecycleObservation;
  now: number;
  onMatched?: WorkboardLifecycleMatchHandler;
  isCurrent?: () => boolean;
}): Promise<{ cards: readonly WorkboardCard[]; count: number }> {
  if (params.isCurrent?.() === false) {
    return { cards: [], count: 0 };
  }
  const cards = (
    await params.store.list(
      params.source.sessionKey || params.source.runId
        ? {
            ...(params.source.sessionKey ? { sessionKey: params.source.sessionKey } : {}),
            ...(params.source.runId ? { runId: params.source.runId } : {}),
          }
        : {},
    )
  ).filter(
    (card) => !card.metadata?.archivedAt && workboardCardMatchesLifecycleLink(card, params.source),
  );
  if (params.isCurrent?.() === false) {
    return { cards: [], count: 0 };
  }
  const updates = Promise.all(
    cards.map((card) => {
      const projection = {
        ...LIFECYCLE_TARGETS[params.observation.state],
        sourceUpdatedAt: params.observation.sourceUpdatedAt,
        stale: params.observation.stale,
        now: params.now,
        ...(params.source.sessionKey
          ? {
              association: {
                ...(cardSessionKey(card) ? { expectedSessionKey: cardSessionKey(card) } : {}),
                ...(cardRunId(card) ? { expectedRunId: cardRunId(card) } : {}),
                sessionKey: params.source.sessionKey,
                ...(params.source.runId ? { runId: params.source.runId } : {}),
                acceptedAt: params.observation.sourceUpdatedAt ?? params.now,
              },
            }
          : {}),
      };
      return params.store.syncLifecycle(card.id, projection, params.isCurrent);
    }),
  );
  await Promise.all([
    updates,
    params.onMatched?.({
      cards,
      ...(params.source.sessionKey ? { sessionKey: params.source.sessionKey } : {}),
    }),
  ]);
  return { cards, count: (await updates).filter(Boolean).length };
}

export async function syncWorkboardSubagentEnded(params: {
  store: WorkboardStore;
  requesterSessionKey?: string;
  runtime?: {
    worktrees: WorkboardWorktreeCleanupRuntime;
    subagent: Pick<OpenClawPluginApi["runtime"]["subagent"], "waitForRun">;
  };
  event: {
    targetSessionKey: string;
    runId?: string;
    endedAt?: number;
    outcome?: "ok" | "error" | "timeout" | "killed" | "reset" | "deleted";
  };
  now?: number;
  onMatched?: WorkboardLifecycleMatchHandler;
}): Promise<number> {
  const now = params.now ?? Date.now();
  const synced = await syncWorkboardLifecycleEvent({
    store: params.store,
    source: { sessionKey: params.event.targetSessionKey, runId: params.event.runId },
    observation: {
      state:
        params.event.outcome !== "ok"
          ? "failed"
          : params.requesterSessionKey === params.event.targetSessionKey
            ? "turnEnded"
            : "succeeded",
      sourceUpdatedAt: params.event.endedAt ?? now,
    },
    now,
    ...(params.onMatched ? { onMatched: params.onMatched } : {}),
  });
  if (params.runtime) {
    for (const matched of synced.cards) {
      const card = await params.store.get(matched.id);
      if (card && isWorkboardWorktreeCleanupCandidate(card)) {
        if (params.event.runId) {
          await params.runtime.subagent.waitForRun({ runId: params.event.runId });
        }
        await cleanupWorkboardCardWorktree({
          store: params.store,
          worktrees: params.runtime.worktrees,
          card,
        });
      }
    }
  }
  return synced.count;
}

async function syncWorkboardRunSettled(params: {
  store: WorkboardStore;
  event: WorkboardRunEvent;
  isCurrent?: () => boolean;
  onMatched?: WorkboardLifecycleMatchHandler;
}): Promise<number> {
  const { event } = params;
  const phase = event.data.phase;
  if (
    event.stream !== "lifecycle" ||
    (phase !== "end" && phase !== "error") ||
    event.data.executionSettled !== true ||
    isAgentLifecycleYieldedWaiting(event.data) ||
    !event.sessionKey
  ) {
    return 0;
  }
  const outcome = resolveAgentRunLifecycleTerminalFacts({ phase, data: event.data });
  return (
    await syncWorkboardLifecycleEvent({
      store: params.store,
      source: { sessionKey: event.sessionKey, runId: event.runId },
      observation: {
        state: outcome.status === "ok" ? "turnEnded" : "failed",
        sourceUpdatedAt: event.ts,
      },
      now: event.ts,
      onMatched: params.onMatched,
      isCurrent: params.isCurrent,
    })
  ).count;
}

function lifecycleFromSession(
  session: WorkboardLifecycleSession,
  now: number,
): WorkboardLifecycleObservation {
  const sourceUpdatedAt = session.updatedAt;
  if (
    session.status === "running" &&
    session.hasActiveRun === false &&
    sourceUpdatedAt !== undefined &&
    now - sourceUpdatedAt >= WORKBOARD_STALE_SESSION_MS
  ) {
    return {
      state: "stale",
      sourceUpdatedAt,
      stale: {
        detectedAt: now,
        lastSessionUpdatedAt: sourceUpdatedAt,
        reason: "Linked session has not reported recent activity.",
      },
    };
  }
  if (session.hasActiveRun === true || session.status === "running") {
    return { state: "running", sourceUpdatedAt };
  }
  if (
    session.abortedLastRun ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  ) {
    return { state: "failed", sourceUpdatedAt };
  }
  if (session.status === "done") {
    return { state: "turnEnded", sourceUpdatedAt };
  }
  return { state: "idle", sourceUpdatedAt };
}

function matchSession({ sessions, complete }: WorkboardLifecycleSessionSnapshot, key: string) {
  if (!complete) {
    return null;
  }
  const exact = sessions.find((entry) => entry.key === key);
  if (exact || !key.startsWith("subagent:workboard-")) {
    return exact;
  }
  const candidates = sessions.filter((entry) => entry.key.endsWith(`:${key}`));
  return candidates.length > 1 ? null : candidates[0];
}

function sessionLifecycleInput(
  card: WorkboardCard,
  session: WorkboardLifecycleSession,
  now: number,
  acceptedAt = session.updatedAt,
): WorkboardLifecycleSync {
  const observation = lifecycleFromSession(session, now);
  return {
    ...LIFECYCLE_TARGETS[observation.state],
    sourceUpdatedAt: observation.sourceUpdatedAt,
    stale: observation.stale,
    now,
    association: {
      expectedSessionKey: cardSessionKey(card),
      expectedRunId: cardRunId(card),
      sessionKey: session.key,
      acceptedAt,
    },
  };
}

function normalizeSession(value: unknown): WorkboardLifecycleSession | undefined {
  if (!isRecord(value) || typeof value.key !== "string" || !value.key) {
    return undefined;
  }
  const status =
    value.status === "running" ||
    value.status === "done" ||
    value.status === "failed" ||
    value.status === "killed" ||
    value.status === "timeout"
      ? value.status
      : undefined;
  return {
    key: value.key,
    ...(typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
      ? { updatedAt: value.updatedAt }
      : {}),
    ...(status ? { status } : {}),
    ...(typeof value.hasActiveRun === "boolean" ? { hasActiveRun: value.hasActiveRun } : {}),
    ...(value.abortedLastRun === true ? { abortedLastRun: true } : {}),
  };
}

export async function readWorkboardLifecycleSessions(
  gateway: Pick<OpenClawPluginApi["runtime"]["gateway"], "isAvailable"> & {
    request: (
      ...args: Parameters<OpenClawPluginApi["runtime"]["gateway"]["request"]>
    ) => Promise<unknown>;
  },
  options: WorkboardLifecycleSessionReadOptions,
): Promise<WorkboardLifecycleSessionSnapshot> {
  const { isCurrent = () => true } = options;
  const incomplete = { sessions: [], complete: false };
  if (!isCurrent() || !(await gateway.isAvailable()) || !isCurrent()) {
    return incomplete;
  }
  if (parseAgentSessionKey(options.sessionKey)) {
    const payload = await gateway.request(
      "sessions.describe",
      { key: options.sessionKey, includeDerivedTitles: false, includeLastMessage: false },
      { scopes: ["operator.read"] },
    );
    if (!isCurrent()) {
      return incomplete;
    }
    if (!isRecord(payload) || (payload.session !== null && !isRecord(payload.session))) {
      throw new Error("sessions.describe returned an invalid lifecycle snapshot");
    }
    const session = normalizeSession(payload.session);
    return { sessions: session ? [session] : [], complete: true };
  }
  if (options.sessionKey.startsWith("subagent:workboard-")) {
    const sweep: WorkboardLifecycleSweep = options.sweep ?? {};
    sweep.agentIds ??= gateway
      .request("agents.list", {}, { scopes: ["operator.read"] })
      .then((payload) => {
        if (!isRecord(payload) || !Array.isArray(payload.agents)) {
          throw new Error("agents.list returned an invalid ownership snapshot");
        }
        return payload.agents.map((agent) => {
          if (!isRecord(agent) || typeof agent.id !== "string" || !agent.id) {
            throw new Error("agents.list returned an invalid agent identity");
          }
          return agent.id;
        });
      });
    const sessions: WorkboardLifecycleSession[] = [];
    const agentIds = await sweep.agentIds;
    if (!isCurrent()) {
      return incomplete;
    }
    for (const agentId of agentIds) {
      const exact = await readWorkboardLifecycleSessions(gateway, {
        sessionKey: `agent:${agentId}:${options.sessionKey}`,
        isCurrent,
      });
      if (!exact.complete || !isCurrent()) {
        return incomplete;
      }
      sessions.push(...exact.sessions);
    }
    return { sessions, complete: true };
  }
  let includeUnknown = false;
  if (options.sessionKey === "unknown") {
    const agentsPayload = await gateway.request("agents.list", {}, { scopes: ["operator.read"] });
    if (!isCurrent()) {
      return incomplete;
    }
    if (!isRecord(agentsPayload) || typeof agentsPayload.selectionRequired !== "boolean") {
      throw new Error("agents.list returned an invalid ownership snapshot");
    }
    includeUnknown = !agentsPayload.selectionRequired;
  }
  const payload = await gateway.request(
    "sessions.list",
    {
      source: "workboard-lifecycle",
      rowMode: "compact",
      search: options.sessionKey,
      limit: WORKBOARD_SESSION_LOOKUP_LIMIT,
      configuredAgentsOnly: true,
      archived: "all",
      includeGlobal: false,
      includeUnknown,
    },
    { scopes: ["operator.read"] },
  );
  if (!isCurrent()) {
    return incomplete;
  }
  if (!isRecord(payload) || !Array.isArray(payload.sessions)) {
    throw new Error("sessions.list returned an invalid lifecycle snapshot");
  }
  const sessions = payload.sessions.flatMap((value) => {
    const session = normalizeSession(value);
    return session ? [session] : [];
  });
  return {
    sessions,
    complete:
      sessions.some((session) => session.key === options.sessionKey) ||
      payload.sessions.length < WORKBOARD_SESSION_LOOKUP_LIMIT,
  };
}

export function createWorkboardLifecycleService(params: {
  store: WorkboardStore;
  worktrees?: WorkboardWorktreeCleanupRuntime;
  readSessions: WorkboardLifecycleSessionReader;
  onMatched?: WorkboardLifecycleMatchHandler;
}): WorkboardLifecycleService {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let begin: (() => void) | undefined;
  let removeDrainListener: (() => void) | undefined;
  let cleanupCursor = 0;
  let handleRunSettled: WorkboardRunSettledHandler | undefined;
  let readTerminalSession: WorkboardStore["readTerminalSession"];
  const cleanupWorktrees = async (
    cards: readonly WorkboardCard[],
    warn: (message: string) => void,
    isCurrent: () => boolean,
  ) => {
    if (!params.worktrees) {
      return;
    }
    const candidates = cards.filter(isWorkboardWorktreeCleanupCandidate);
    const start = cleanupCursor % Math.max(candidates.length, 1);
    const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
    const batch = rotated.slice(0, WORKBOARD_WORKTREE_CLEANUP_SWEEP_LIMIT);
    cleanupCursor = candidates.length === 0 ? 0 : (start + batch.length) % candidates.length;
    for (const card of batch) {
      if (!isCurrent()) {
        break;
      }
      try {
        await cleanupWorkboardCardWorktree({
          store: params.store,
          worktrees: params.worktrees,
          card,
        });
      } catch (error) {
        warn(`workboard worktree cleanup failed for card ${card.id}: ${String(error)}`);
      }
    }
  };
  const stop = () => {
    if (params.store.readTerminalSession === readTerminalSession) {
      params.store.readTerminalSession = undefined;
    }
    if (workboardLifecycleGatewayState.onRunSettled === handleRunSettled) {
      workboardLifecycleGatewayState.onRunSettled = undefined;
    }
    handleRunSettled = undefined;
    removeDrainListener?.();
    removeDrainListener = undefined;
    generation += 1;
    begin = undefined;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const onGatewayStop = () => {
    workboardLifecycleGatewayState.ready = false;
    workboardLifecycleGatewayState.abortSignal = undefined;
    stop();
  };
  const beginWhenGatewayReady = () => {
    if (!workboardLifecycleGatewayState.ready) {
      return;
    }
    removeDrainListener?.();
    const signal = workboardLifecycleGatewayState.abortSignal;
    if (signal?.aborted) {
      onGatewayStop();
      return;
    }
    signal?.addEventListener("abort", onGatewayStop, { once: true });
    removeDrainListener = () => signal?.removeEventListener("abort", onGatewayStop);
    begin?.();
  };
  return {
    id: "workboard-lifecycle-sync",
    async onRunSettled(event) {
      await workboardLifecycleGatewayState.onRunSettled?.(event);
    },
    start(ctx) {
      const owner = ++generation;
      const isCurrent = () =>
        generation === owner && workboardLifecycleGatewayState.onRunSettled === handleRunSettled;
      const readSessions = AsyncResource.bind(params.readSessions);
      let begun = false;
      const onMatched: WorkboardLifecycleMatchHandler = async (input) => {
        if (isCurrent()) {
          await params.onMatched?.(input);
        }
      };
      readTerminalSession = async (card, now) => {
        const sessionKey = workboardCardSessionLookupKey(card);
        let snapshot: WorkboardLifecycleSessionSnapshot;
        try {
          snapshot = await readSessions({ sessionKey });
        } catch (error) {
          ctx.logger.warn(`Workboard could not check expired card ${card.id}: ${String(error)}`);
          return undefined;
        }
        const session = matchSession(snapshot, sessionKey);
        if (session?.updatedAt === undefined || !sessionProvesPreparedAcceptance(session)) {
          return undefined;
        }
        const input = sessionLifecycleInput(card, session, now);
        return input.turnEnded || input.targetStatus === "blocked"
          ? { input, onMatched: () => onMatched({ cards: [card], sessionKey: session.key }) }
          : undefined;
      };
      params.store.readTerminalSession = readTerminalSession;
      const reconcile = async () => {
        try {
          await params.store.runOperation(async () => {
            if (!isCurrent()) {
              return;
            }
            const cards = await params.store.list({ lifecycle: true });
            if (!isCurrent()) {
              return;
            }
            const cardsByKey = new Map<string, WorkboardCard[]>();
            const now = Date.now();
            const sweep: WorkboardLifecycleSweep = {};
            for (const card of cards.filter((candidate) =>
              needsWorkboardLifecycleReconciliation(candidate, now),
            )) {
              const key = workboardCardSessionLookupKey(card);
              const group = cardsByKey.get(key) ?? [];
              group.push(card);
              cardsByKey.set(key, group);
            }
            for (const [sessionKey, linkedCards] of cardsByKey) {
              if (!isCurrent()) {
                return;
              }
              try {
                const snapshot = await readSessions({ sessionKey, sweep, isCurrent });
                const session = matchSession(snapshot, sessionKey);
                if (session === null) {
                  continue;
                }
                const store = params.store;
                for (const card of linkedCards) {
                  if (!isCurrent()) {
                    return;
                  }
                  const launch = card.metadata?.automation?.launch;
                  const preparedAcceptanceAt =
                    launch?.phase === "prepared" &&
                    session &&
                    sessionProvesPreparedAcceptance(session)
                      ? session.hasActiveRun === true
                        ? Math.max(now, launch.preparedAt)
                        : session.updatedAt
                      : undefined;
                  if (
                    launch?.phase === "prepared" &&
                    (preparedAcceptanceAt === undefined || preparedAcceptanceAt < launch.preparedAt)
                  ) {
                    if (isWorkboardCardStarting(store, card.id)) {
                      continue;
                    }
                    const failure = {
                      expectedLaunch: launch,
                      reason:
                        "Gateway did not accept the prepared Workboard session before restart.",
                      failedAt: now,
                    };
                    await store.failPreparedLaunch(card.id, failure, isCurrent);
                    continue;
                  }
                  if (!session) {
                    continue;
                  }
                  const input = sessionLifecycleInput(card, session, now, preparedAcceptanceAt);
                  if (await store.syncLifecycle(card.id, input, isCurrent)) {
                    if (input.turnEnded || input.targetStatus === "blocked") {
                      await onMatched({ cards: [card], sessionKey: session.key });
                    }
                  }
                }
              } catch (error) {
                if (isCurrent()) {
                  ctx.logger.warn(`workboard lifecycle sync failed: ${String(error)}`);
                }
              }
            }
            if (!isCurrent()) {
              return;
            }
            // Reconciliation can move a running worktree card to a terminal status;
            // re-read only the bounded candidate set before cleanup.
            const cleanupCards =
              cardsByKey.size > 0 ? await params.store.list({ lifecycle: true }) : cards;
            if (isCurrent()) {
              await cleanupWorktrees(
                cleanupCards,
                (message) => ctx.logger.warn(message),
                isCurrent,
              );
            }
          });
        } catch (error) {
          if (isCurrent()) {
            ctx.logger.warn(`workboard lifecycle recovery failed: ${String(error)}`);
          }
        } finally {
          if (isCurrent()) {
            timer = setTimeout(() => void reconcile(), WORKBOARD_LIFECYCLE_SWEEP_MS);
            timer.unref?.();
          }
        }
      };
      handleRunSettled = AsyncResource.bind(async (event) => {
        if (!isCurrent()) {
          return;
        }
        await params.store.runOperation(() =>
          syncWorkboardRunSettled({ store: params.store, event, isCurrent, onMatched }),
        );
      });
      workboardLifecycleGatewayState.onRunSettled = handleRunSettled;
      begin = () => {
        if (!isCurrent() || begun) {
          return;
        }
        begun = true;
        void reconcile();
      };
      beginWhenGatewayReady();
    },
    stop,
    onGatewayStart(abortSignal) {
      workboardLifecycleGatewayState.ready = true;
      workboardLifecycleGatewayState.abortSignal = abortSignal;
      beginWhenGatewayReady();
    },
    onGatewayStop,
  };
}
