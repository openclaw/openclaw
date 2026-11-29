import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { createSessionActivityNoteState } from "../agents/session-activity-notes.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import { resolveUtilityModelRefForAgent } from "../agents/utility-model.js";
import { resolveSessionObserverDigestForLifecycle } from "../config/sessions/observer-digest.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import type { SessionObserverEvent } from "./session-observer-contract.js";
import { createSessionObserverModelSlots } from "./session-observer-model-slots.js";
import {
  isSameSessionObserverLifecycle,
  markSessionObserverRunSuperseded,
  rememberSessionObserverRevisionFloor,
  snapshotSessionObserverRevisionFloor,
} from "./session-observer-model.js";
import type {
  DormantSessionObserverRun,
  SessionObserverDeps,
  SessionObserverRevisionFloor,
  SessionObserverState,
} from "./session-observer-model.js";
import { onGatewaySessionReset } from "./session-reset-notifications.js";
import { resolveSessionSubscriptionKey } from "./session-subscription-keys.js";
import { resolveSessionUtilityPrimary } from "./session-utility-route.js";

export function createSessionObserverLifecycle(params: {
  getConfig: SessionObserverDeps["getConfig"];
  refreshAfterReset: (
    sessionKey: string,
    agentId: string,
    consume: (session: SessionEntry | undefined) => void,
  ) => void;
  isTerminal: (runId: string) => boolean;
  clearPendingTerminalError: (runId: string) => void;
  releaseState: (state: SessionObserverState) => void;
}) {
  const states = new Map<string, SessionObserverState>();
  const dormantRuns = new Map<string, DormantSessionObserverRun>();
  const revisionFloors = new Map<string, SessionObserverRevisionFloor>();
  const supersededRuns = new Map<string, number>();
  const disabledRuns = new Set<string>();
  const demoteModel = (state: SessionObserverState) => {
    clearTimeout(state.timer);
    state.timer = undefined;
    state.activeController?.abort();
    state.preparedPromise = undefined;
    state.utilityModelRef = undefined;
    state.consecutiveFailures = 0;
  };
  const modelSlots = createSessionObserverModelSlots({ states, demote: demoteModel });
  const resolveModel = ({
    agentId,
    sessionPrimary,
  }: Pick<SessionObserverState, "agentId" | "sessionPrimary">) =>
    resolveUtilityModelRefForAgent({ cfg: params.getConfig(), agentId, ...sessionPrimary });
  const claimModel = (modelRef: string | undefined, current?: SessionObserverState) =>
    modelRef && modelSlots.claim(current) ? modelRef : undefined;
  // No observer state or notes for a provider with no utility route. Keep only the
  // session's routing inputs so config and catalog changes can make it eligible.
  const unoffered = new Map<
    string,
    { agentId: string; store?: string; selection: Partial<SessionEntry> }
  >();
  const unsubscribeRows = sessionChanges.subscribeFacts((change) => {
    if (
      !unoffered.size ||
      !sessionChangeScopeAffectsStoredRows(change) ||
      change.scope === "transcript"
    ) {
      return;
    }
    if ("all" in change || (!change.agentId && change.sessionKey === "global")) {
      unoffered.clear();
    } else {
      unoffered.delete(
        change.agentId
          ? resolveSessionSubscriptionKey(change.sessionKey, change.agentId)
          : change.sessionKey,
      );
    }
  });
  const mayUseModel = (scopeKey: string, agentId: string, event: SessionObserverEvent) => {
    const cfg = params.getConfig();
    if (readUtilityModelSetting(cfg, agentId).kind === "disabled") {
      return false;
    }
    const miss = unoffered.get(scopeKey);
    if (
      !miss ||
      miss.agentId !== agentId ||
      miss.store !== cfg.session?.store ||
      event.stream === "lifecycle"
    ) {
      return true;
    }
    return Boolean(
      resolveModel({
        agentId,
        sessionPrimary: resolveSessionUtilityPrimary(cfg, agentId, miss.selection),
      }),
    );
  };
  const admissionRoute = (
    scopeKey: string,
    agentId: string,
    session: SessionEntry,
    watchesModel: boolean,
    isPreamble: boolean,
  ) => {
    const cfg = params.getConfig();
    const sessionPrimary = resolveSessionUtilityPrimary(cfg, agentId, session);
    const modelRef = watchesModel ? resolveModel({ agentId, sessionPrimary }) : undefined;
    const utilityModelRef = claimModel(modelRef, states.get(scopeKey));
    if (utilityModelRef || isPreamble) {
      return { sessionPrimary, utilityModelRef };
    }
    if (!modelRef && watchesModel) {
      unoffered.set(scopeKey, {
        agentId,
        store: cfg.session?.store,
        selection: {
          authProfileOverride: session.authProfileOverride,
          modelOverride: session.modelOverride,
          modelOverrideSource: session.modelOverrideSource,
          providerOverride: session.providerOverride,
          modelOverrideRouteResolution: session.modelOverrideRouteResolution,
          modelOverrideFallbackOriginModel: session.modelOverrideFallbackOriginModel,
          modelOverrideFallbackOriginProvider: session.modelOverrideFallbackOriginProvider,
        },
      });
      pruneMapToMaxSize(unoffered, 256);
    }
    return undefined;
  };

  const isTracked = (state: SessionObserverState): boolean =>
    states.get(resolveSessionSubscriptionKey(state.sessionKey, state.agentId)) === state;

  const dropState = (state: SessionObserverState) => {
    params.releaseState(state);
    if (isTracked(state)) {
      const scopeKey = resolveSessionSubscriptionKey(state.sessionKey, state.agentId);
      if (
        state.terminalHealth === "failed" &&
        !params.isTerminal(state.runId) &&
        !supersededRuns.has(state.runId) &&
        state.previousDigest
      ) {
        rememberSessionObserverRevisionFloor(
          revisionFloors,
          scopeKey,
          snapshotSessionObserverRevisionFloor(state),
        );
      }
      states.delete(scopeKey);
    }
  };

  const retireRun = (runId: string) => {
    markSessionObserverRunSuperseded(supersededRuns, runId, Date.now());
    params.clearPendingTerminalError(runId);
    dormantRuns.delete(runId);
    disabledRuns.delete(runId);
  };

  const retireObsolete = (scopeKey: string, session: SessionEntry | undefined): void => {
    unoffered.delete(scopeKey);
    const matches = (owner: SessionObserverRevisionFloor) => {
      try {
        owner.reader?.assertCurrent();
        return isSameSessionObserverLifecycle(owner, session);
      } catch {
        return false;
      }
    };
    const state = states.get(scopeKey);
    if (state && !matches(state)) {
      retireRun(state.runId);
      dropState(state);
    }
    for (const run of dormantRuns.values()) {
      if (
        resolveSessionSubscriptionKey(run.sessionKey, run.agentId) === scopeKey &&
        !matches(run)
      ) {
        retireRun(run.runId);
      }
    }
    const floor = revisionFloors.get(scopeKey);
    if (floor && !matches(floor)) {
      if (floor.previousDigest?.runId) {
        retireRun(floor.previousDigest.runId);
      }
      revisionFloors.delete(scopeKey);
    }
  };

  const acceptPublication = (
    state: SessionObserverState,
    session: SessionEntry | undefined,
  ): boolean => {
    if (!isTracked(state)) {
      return false;
    }
    if (isSameSessionObserverLifecycle(state, session)) {
      return true;
    }
    retireObsolete(resolveSessionSubscriptionKey(state.sessionKey, state.agentId), session);
    return false;
  };

  const admit = (
    event: SessionObserverEvent,
    sessionKey: string,
    agentId: string,
    session: SessionEntry,
  ): SessionObserverState => {
    const scopeKey = resolveSessionSubscriptionKey(sessionKey, agentId);
    const dormant = dormantRuns.get(event.runId);
    if (dormant && isSameSessionObserverLifecycle(dormant, session)) {
      dormantRuns.delete(event.runId);
      const state: SessionObserverState = {
        ...createSessionActivityNoteState(),
        ...dormant,
        ...(dormant.lastPreambleHeadline
          ? { lastPublishedPreambleHeadline: dormant.lastPreambleHeadline }
          : {}),
        lastActivityAt: event.ts,
        lastRunAt: Date.now(),
        lastDigestNoteSequence: 0,
        inFlight: false,
        finalPending: false,
      };
      states.set(scopeKey, state);
      return state;
    }
    const previousDigest = resolveSessionObserverDigestForLifecycle(
      session.observerDigest,
      session,
    );
    const startedAt =
      asFiniteNumber(event.data.startedAt) ?? session.startedAt ?? event.ts ?? Date.now();
    const state: SessionObserverState = {
      ...createSessionActivityNoteState(),
      sessionKey,
      sessionId: session.sessionId,
      lifecycleRevision: session.lifecycleRevision,
      runId: event.runId,
      agentId,
      startedAt,
      lastActivityAt: event.ts,
      lastRunAt: startedAt,
      lastPersistedAt: previousDigest?.updatedAt,
      revision: previousDigest?.revision ?? 0,
      digestCount: 0,
      consecutiveFailures: 0,
      lastDigestNoteSequence: 0,
      previousDigest,
      inFlight: false,
      finalPending: false,
    };
    states.set(scopeKey, state);
    return state;
  };

  const unsubscribeReset = onGatewaySessionReset((sessionKey, suppliedAgentId) => {
    const agentId =
      suppliedAgentId ?? resolveSessionAgentId({ sessionKey, config: params.getConfig() });
    // Reset notification can follow awaited cleanup. Preserve a newer admitted owner.
    params.refreshAfterReset(sessionKey, agentId, (session) =>
      retireObsolete(resolveSessionSubscriptionKey(sessionKey, agentId), session),
    );
  });

  return {
    states,
    modelSlots,
    demoteModel,
    resolveModel,
    claimModel: (state: SessionObserverState) => claimModel(resolveModel(state), state),
    mayUseModel,
    admissionRoute,
    dormantRuns,
    revisionFloors,
    supersededRuns,
    disabledRuns,
    isTracked,
    dropState,
    retireObsolete,
    acceptPublication,
    admit,
    dispose() {
      unsubscribeRows();
      unsubscribeReset();
      for (const state of states.values()) {
        dropState(state);
      }
      dormantRuns.clear();
      revisionFloors.clear();
      supersededRuns.clear();
      disabledRuns.clear();
      unoffered.clear();
    },
  };
}
