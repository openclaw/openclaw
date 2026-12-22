import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { SessionObserverDigest } from "../../packages/gateway-protocol/src/schema/sessions.js";
import {
  AGENT_RUN_TERMINAL_RETRY_GRACE_MS,
  isDefinitiveRunLifecycle,
} from "../agents/agent-run-terminal-outcome.js";
import {
  flushSessionActivityAssistantNote,
  noteSessionActivityEvent,
  terminalHealthFor,
} from "../agents/session-activity-notes.js";
import { resolveSessionObserverDigestForLifecycle } from "../config/sessions/observer-digest.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getTerminalCancellationReceiptIdentity } from "../sessions/terminal-cancellation-save.js";
import {
  createSessionObserverAudience,
  createSessionObserverAudienceLifecycle,
} from "./session-observer-audience.js";
import { createSessionObserverCompanionSnapshotReader } from "./session-observer-companion.js";
import {
  createSessionObserverCompletion,
  SessionObserverOwnerRefusal,
} from "./session-observer-completion.js";
import type { SessionObserverEvent, SessionObserverService } from "./session-observer-contract.js";
import { createSessionObserverLifecycle } from "./session-observer-lifecycle.js";
import {
  createDormantSessionObserverRun,
  defaultCompleteModel,
  defaultPersistDigest,
  defaultPrepareModel,
  defaultReadSession,
  isSameSessionObserverLifecycle,
  markSessionObserverRunSuperseded,
  rememberSessionObserverDisabledRun,
  rememberSessionObserverDormantRun,
  rememberSessionObserverRevisionFloor,
  snapshotSessionObserverRevisionFloor,
} from "./session-observer-model.js";
import type {
  DormantSessionObserverRun,
  SessionObserverDeps,
  SessionObserverRead,
  SessionObserverState,
} from "./session-observer-model.js";
import { createSessionObserverDigestPersister } from "./session-observer-persistence.js";
import { createSessionObserverPreamblePublisher } from "./session-observer-preamble.js";
import { createSessionObserverTerminalPublisher } from "./session-observer-terminal.js";
import {
  createSessionObserverWork,
  type SessionObserverEventSteps,
} from "./session-observer-work.js";
import { resolveSessionSubscriptionKey } from "./session-subscription-keys.js";

const observerLog = createSubsystemLogger("gateway/session-observer");

const MIN_NOTES_PER_DIGEST = 4;
const MIN_DIGEST_INTERVAL_MS = 12_000;
const MAX_DIGESTS_PER_RUN = 40;
const MAX_LIVE_DIGESTS_PER_RUN = MAX_DIGESTS_PER_RUN - 1;
const MAX_CONSECUTIVE_FAILURES = 2;
const FINAL_DIGEST_MIN_RUN_MS = 30_000;
function ownsSavedStop(session: SessionEntry | undefined, runId: string): boolean {
  return Boolean(
    session?.lifecycleRevision?.trim() &&
    runId.trim() &&
    session.status === "killed" &&
    session.lifecycleRunId === undefined &&
    session.lastRunId === runId &&
    (session.activeWriterRunId === undefined || session.activeWriterRunId === runId),
  );
}

function matchesRetainedStopWriter(session: SessionEntry, runId: string): boolean {
  return (
    session.lifecycleRunId === undefined &&
    (session.status === undefined || session.status === "killed") &&
    (session.activeWriterRunId === undefined || session.activeWriterRunId === runId) &&
    (session.lastRunId === undefined ||
      session.lastRunId === runId ||
      session.activeWriterRunId === runId)
  );
}

function resolveSavedStopStart(session: SessionEntry, runId: string): number | undefined {
  if (session.lastRunId !== runId && session.activeWriterRunId !== runId) {
    return undefined;
  }
  const start = asFiniteNumber(session.startedAt);
  return start !== undefined && start > 0 ? start : undefined;
}

function bindSavedStopReader(
  reader: SessionObserverRead,
  event: SessionObserverEvent,
  retained?: Pick<SessionObserverState, "sessionId" | "lifecycleRevision">,
): SessionObserverRead {
  const receipt = getTerminalCancellationReceiptIdentity(event);
  const { runId } = event;
  let owner = retained;
  return {
    ...reader,
    withRead: (consume) =>
      reader.withRead((session) => {
        if (
          !session ||
          (receipt && !isSameSessionObserverLifecycle(receipt, session)) ||
          (owner && !isSameSessionObserverLifecycle(owner, session)) ||
          !(retained ? matchesRetainedStopWriter(session, runId) : ownsSavedStop(session, runId))
        ) {
          return consume(undefined);
        }
        owner ??= { sessionId: session.sessionId, lifecycleRevision: session.lifecycleRevision };
        return consume(session);
      }),
  };
}

export function createSessionObserver(deps: SessionObserverDeps): SessionObserverService {
  const resolveStorePath = (agentId: string) =>
    resolveSessionStorePathCore(deps.getConfig().session?.store, { agentId });
  const readSession: NonNullable<SessionObserverDeps["readSession"]> =
    deps.readSession ??
    ((sessionKey, agentId) =>
      deps.getSessionRowProjection?.()?.sharingTarget({ key: sessionKey, agentId })?.entry);
  const persistDigest: NonNullable<SessionObserverDeps["persistDigest"]> = (params) =>
    params.reader
      ? params.reader.persist(params)
      : (
          deps.persistDigest ??
          ((input) =>
            defaultPersistDigest({ ...input, storePath: resolveStorePath(input.agentId) }))
        )(params);
  const contextlessTerminalRuns = new Map<string, number>();
  const terminalRuns = new Map<string, number>();
  const acceptedCancellations = new Map<
    string,
    {
      event: SessionObserverEvent;
      retained?: DormantSessionObserverRun;
      finalNotes?: SessionObserverState["notes"];
    }
  >();
  const pendingFirstStops = new Map<string, SessionObserverEvent>();
  const confirmedFinals = new WeakMap<
    SessionObserverState,
    { event: SessionObserverEvent; first: boolean }
  >();
  const pendingTerminalErrors = new Map<string, ReturnType<typeof setTimeout>>();
  const visibleConnections = new Set<string>();
  const clearPendingTerminalError = (runId: string) => {
    clearTimeout(pendingTerminalErrors.get(runId));
    pendingTerminalErrors.delete(runId);
  };
  const lifecycle = createSessionObserverLifecycle({
    getConfig: deps.getConfig,
    refreshAfterReset: (sessionKey, agentId, consume) => {
      pendingFirstStops.delete(resolveSessionSubscriptionKey(sessionKey, agentId));
      work.refreshAfterReset(sessionKey, agentId, consume);
    },
    isTerminal: (runId) => terminalRuns.has(runId),
    clearPendingTerminalError,
    releaseState: (state) => {
      preamblePublisher.clear(state);
      clearTimeout(state.timer);
      state.activeController?.abort();
    },
  });
  const { states, dormantRuns, pendingTerminalRuns, revisionFloors, supersededRuns, disabledRuns } =
    lifecycle;
  const companionReader = createSessionObserverCompanionSnapshotReader({
    getConfig: deps.getConfig,
    readSession,
    states,
    retireObsolete: lifecycle.retireObsolete,
  });
  const work = createSessionObserverWork({
    deps,
    companionReader,
    states,
    handleEventSteps,
    acceptEvent: retainCancellation,
    canPublish: (state, session) =>
      audienceLifecycle.stateIsCurrent(state) && lifecycle.acceptPublication(state, session),
    beginClose: () => {
      pendingTerminalErrors.forEach((_timer, runId) => clearPendingTerminalError(runId));
      preamblePublisher.dispose();
      audienceLifecycle.unsubscribe();
      for (const state of states.values()) {
        clearTimeout(state.timer);
        state.activeController?.abort();
      }
    },
    finishClose: () => {
      pendingTerminalErrors.forEach((_timer, runId) => clearPendingTerminalError(runId));
      lifecycle.dispose();
      terminalRuns.clear();
      acceptedCancellations.clear();
      pendingFirstStops.clear();
      contextlessTerminalRuns.clear();
      visibleConnections.clear();
    },
    reportError: (error) =>
      observerLog.warn("session observer work failed", { error: formatErrorMessage(error) }),
  });
  const audience = createSessionObserverAudience({
    subscribers: deps.subscribers,
    sessionEventSubscribers: deps.sessionEventSubscribers,
    isVisible: (connId) => visibleConnections.has(connId),
    getConfig: deps.getConfig,
  });
  type ObservedAudience = ReturnType<typeof audience.classify>;
  const broadcastDigest = (
    digest: SessionObserverDigest,
    connIds: ReadonlySet<string>,
    agentId: string,
  ) =>
    deps.broadcastToConnIds(
      "session.observer",
      digest,
      connIds,
      audience.deliveryOptions(digest.sessionKey, agentId),
    );
  const runStillCurrent = (runId: string, sessionKey: string, agentId: string) => () =>
    !work.disposed &&
    !supersededRuns.has(runId) &&
    (states.get(resolveSessionSubscriptionKey(sessionKey, agentId))?.runId ?? runId) === runId;

  const persistAcceptedDigest = createSessionObserverDigestPersister({
    persistDigest,
    stillCurrent: runStillCurrent,
    onMissingEntry: (state) => {
      disableModelForRun(state);
    },
    onError: (state, error) =>
      observerLog.warn("session observer digest persistence failed", {
        sessionKey: state.sessionKey,
        runId: state.runId,
        error: formatErrorMessage(error),
      }),
  });
  const preamblePublisher = createSessionObserverPreamblePublisher({
    isCurrent: (state) => audienceLifecycle.stateIsCurrent(state),
    preparePublication: (state, publish) =>
      parkCancellation(state.runId) ? undefined : work.preparePublication(state, publish),
    broadcast: (state, digest) =>
      broadcastDigest(digest, audience.recipients(state.sessionKey, state.agentId), state.agentId),
    persist: (state, digest) => {
      work.background(() => persistAcceptedDigest(state, digest, false, "preamble"));
    },
  });

  const synthesizeTerminalDigest = createSessionObserverTerminalPublisher({
    observedCancellationSave: deps.observedCancellationSave,
    dormantRuns,
    readSession:
      deps.readSession ??
      ((sessionKey, agentId) => defaultReadSession(sessionKey, agentId, resolveStorePath(agentId))),
    persistDigest,
    work,
    runStillCurrent,
    broadcast: (digest, agentId, visibleOnly) => {
      const recipients = new Set(
        [...audience.recipients(digest.sessionKey, agentId)].filter(
          (connId) => !visibleOnly || visibleConnections.has(connId),
        ),
      );
      if (recipients.size > 0) {
        broadcastDigest(digest, recipients, agentId);
      }
    },
    onError: (runId, error) =>
      observerLog.warn("session observer terminal digest synthesis failed", {
        runId,
        error: formatErrorMessage(error),
      }),
  });

  const retireTerminalState = (state: SessionObserverState) => {
    const confirmed = confirmedFinals.get(state);
    work.background(() =>
      synthesizeTerminalDigest(
        confirmed
          ? { event: confirmed.event, reader: state.reader, revisionFloor: state.revision }
          : { state },
      ),
    );
    dormantRuns.delete(state.runId);
    lifecycle.dropState(state);
  };

  const parkState = (state: SessionObserverState) => {
    const dormant = createDormantSessionObserverRun(state);
    const accepted = acceptedCancellations.get(state.runId);
    if (
      accepted &&
      accepted.event.sessionKey?.trim() === state.sessionKey &&
      accepted.event.agentId?.trim() === state.agentId &&
      (accepted.event.sessionId === undefined || accepted.event.sessionId === state.sessionId)
    ) {
      accepted.retained = dormant;
    }
    rememberSessionObserverDormantRun(dormantRuns, revisionFloors, dormant);
    lifecycle.dropState(state);
  };
  function retainCancellation(event: SessionObserverEvent) {
    if (
      event.stream !== "lifecycle" ||
      event.data.phase !== "end" ||
      event.data.status !== "cancelled" ||
      event.data.aborted !== true ||
      event.data.stopReason !== "rpc" ||
      terminalRuns.has(event.runId) ||
      acceptedCancellations.has(event.runId) ||
      pendingTerminalRuns.has(event.runId) ||
      !event.sessionKey?.trim() ||
      !event.agentId?.trim() ||
      work.closing ||
      work.disposed
    ) {
      return undefined;
    }
    const dormant = dormantRuns.get(event.runId);
    const active = states.get(
      resolveSessionSubscriptionKey(event.sessionKey.trim(), event.agentId.trim()),
    );
    const accepted = {
      ...(active?.runId === event.runId &&
      active.utilityModelRef &&
      (event.sessionId === undefined || event.sessionId === active.sessionId)
        ? {
            finalNotes: active.notes.filter(
              (note) => note.sequence > active.lastDigestNoteSequence,
            ),
          }
        : {}),
      event,
      ...(dormant?.sessionKey === event.sessionKey.trim() &&
      dormant.agentId === event.agentId.trim() &&
      (event.sessionId === undefined || event.sessionId === dormant.sessionId)
        ? { retained: dormant }
        : {}),
    };
    acceptedCancellations.set(event.runId, accepted);
    return (failed = false) => {
      if (acceptedCancellations.get(event.runId) === accepted) {
        acceptedCancellations.delete(event.runId);
      }
      if (
        failed &&
        accepted.retained &&
        pendingTerminalRuns.get(event.runId) === accepted.retained
      ) {
        pendingTerminalRuns.delete(event.runId);
      }
    };
  }
  function parkCancellation(runId: string): boolean {
    if (pendingTerminalRuns.has(runId)) {
      return true;
    }
    const accepted = acceptedCancellations.get(runId);
    if (!accepted || !deps.observedCancellationSave?.(accepted.event)) {
      return false;
    }
    const event = accepted.event;
    const sessionKey = event.sessionKey?.trim();
    const agentId = event.agentId?.trim();
    if (!sessionKey || !agentId) {
      return false;
    }
    const active = states.get(resolveSessionSubscriptionKey(sessionKey, agentId));
    const owner = active ?? dormantRuns.get(runId) ?? accepted.retained;
    if (
      owner?.runId === runId &&
      owner.sessionKey === sessionKey &&
      owner.agentId === agentId &&
      (event.sessionId === undefined || event.sessionId === owner.sessionId)
    ) {
      accepted.retained = active ? createDormantSessionObserverRun(active) : owner;
      pendingTerminalRuns.set(runId, accepted.retained);
      dormantRuns.delete(runId);
      if (active) {
        lifecycle.dropState(active);
      }
    }
    return true;
  }
  const suspendState = (state: SessionObserverState) =>
    state.terminalHealth ? retireTerminalState(state) : parkState(state);
  const retireInactiveState = (state: SessionObserverState) => {
    if (!pendingTerminalRuns.has(state.runId)) {
      (work.disposed || supersededRuns.has(state.runId) ? lifecycle.dropState : suspendState)(
        state,
      );
    }
  };

  const disableModelForRun = (state: SessionObserverState) => {
    rememberSessionObserverDisabledRun(disabledRuns, state.runId);
    lifecycle.demoteModel(state);
  };

  const audienceLifecycle = createSessionObserverAudienceLifecycle({
    audience,
    states,
    subscribers: deps.subscribers,
    isCurrent: (state) =>
      !work.closing &&
      !work.disposed &&
      !work.resetting.has(resolveSessionSubscriptionKey(state.sessionKey, state.agentId)) &&
      !parkCancellation(state.runId) &&
      lifecycle.isTracked(state) &&
      deps.getConfig().gateway?.controlUi?.sessionObserver !== false,
    resolveUtilityModelRef: lifecycle.resolveModel,
    suspend: suspendState,
    demote: lifecycle.demoteModel,
  });

  const { modelStateIsCurrent } = audienceLifecycle;

  // Dropping a live observer can race a model completion. Do not reserve an
  // ordered read just to discover that the captured state was already retired.
  const withTrackedSession = <T>(
    state: SessionObserverState,
    consume: (session: ReturnType<typeof readSession>) => T,
  ) => {
    if (!parkCancellation(state.runId) && lifecycle.isTracked(state)) {
      return work.withCurrent(state.reader, state.sessionKey, state.agentId, (session) => {
        const confirmed = confirmedFinals.get(state);
        if (
          confirmed &&
          (!session || (confirmed.first && session.observerDigest?.runId === state.runId))
        ) {
          lifecycle.dropState(state);
          throw new Error("Session observer terminal owner or digest changed");
        }
        return consume(session);
      });
    }
    return Promise.resolve(undefined);
  };
  const requestModelDigest = createSessionObserverCompletion({
    getConfig: deps.getConfig,
    prepareModel: defaultPrepareModel,
    completeModel: defaultCompleteModel,
    isCurrent: modelStateIsCurrent,
    readEntry: (state) => withTrackedSession(state, (session) => session),
  });

  const schedule = (state: SessionObserverState, observedAudience?: ObservedAudience) => {
    const currentAudience = observedAudience ?? audience.classify(state.sessionKey, state.agentId);
    if (!audienceLifecycle.stateIsCurrent(state, currentAudience)) {
      retireInactiveState(state);
      return;
    }
    if (
      !modelStateIsCurrent(state, currentAudience) ||
      state.inFlight ||
      state.timer ||
      state.terminalHealth ||
      state.digestCount >= MAX_LIVE_DIGESTS_PER_RUN ||
      (state.notes.at(-MIN_NOTES_PER_DIGEST)?.sequence ?? 0) <= state.lastDigestNoteSequence
    ) {
      return;
    }
    const delay = Math.max(0, MIN_DIGEST_INTERVAL_MS - (Date.now() - state.lastRunAt));
    if (delay === 0) {
      runDigest(state, false);
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = undefined;
      runDigest(state, false);
    }, delay);
  };

  const runDigest = (state: SessionObserverState, final: boolean) => {
    const currentAudience = audience.classify(state.sessionKey, state.agentId);
    if (!audienceLifecycle.stateIsCurrent(state, currentAudience)) {
      retireInactiveState(state);
      return;
    }
    if (!modelStateIsCurrent(state, currentAudience)) {
      if (final) {
        retireTerminalState(state);
      }
      return;
    }
    if (state.inFlight) {
      state.finalPending ||= final;
      return;
    }
    const digestLimit = final ? MAX_DIGESTS_PER_RUN : MAX_LIVE_DIGESTS_PER_RUN;
    if (state.digestCount >= digestLimit) {
      return;
    }
    flushSessionActivityAssistantNote(state);
    const selectedNotes = state.notes.filter(
      (note) => note.sequence > state.lastDigestNoteSequence,
    );
    if (!final && selectedNotes.length < MIN_NOTES_PER_DIGEST) {
      return;
    }
    if (!final && Date.now() - state.lastRunAt < MIN_DIGEST_INTERVAL_MS) {
      schedule(state);
      return;
    }
    clearTimeout(state.timer);
    state.timer = undefined;
    if (!lifecycle.modelSlots.reserve(state)) {
      state.finalPending ||= final;
      return;
    }
    if (final) {
      state.finalPending = false;
    }
    state.inFlight = true;
    state.lastRunAt = Date.now();
    const lastSelectedSequence = selectedNotes.at(-1)?.sequence ?? state.lastDigestNoteSequence;
    const retireSelectedNotes = () => {
      state.lastDigestNoteSequence = Math.max(state.lastDigestNoteSequence, lastSelectedSequence);
    };
    const digestIsStale = () =>
      !modelStateIsCurrent(state) || (!final && state.terminalHealth !== undefined);
    const acceptDigestPublication = (session: ReturnType<typeof readSession>) => {
      if (digestIsStale()) {
        retireSelectedNotes();
        if (final && lifecycle.isTracked(state)) {
          retireTerminalState(state);
        }
        return false;
      }
      return lifecycle.acceptPublication(state, session);
    };
    state.digestCount += 1;
    work.background(async () => {
      try {
        const modelDigest = await requestModelDigest(
          state,
          selectedNotes.map((note) => note.text),
        );
        const acceptedDigest = await withTrackedSession(state, (session) => {
          if (!acceptDigestPublication(session)) {
            return undefined;
          }
          preamblePublisher.clear(state);
          state.consecutiveFailures = 0;
          state.revision += 1;
          retireSelectedNotes();
          const digest: SessionObserverDigest = {
            sessionKey: state.sessionKey,
            agentId: state.agentId,
            ...(state.sessionId ? { sessionId: state.sessionId } : {}),
            ...(state.lifecycleRevision ? { lifecycleRevision: state.lifecycleRevision } : {}),
            runId: state.runId,
            revision: state.revision,
            updatedAt: Date.now(),
            headline: modelDigest.headline,
            ...(modelDigest.assessment ? { assessment: modelDigest.assessment } : {}),
            health: final ? (state.terminalHealth ?? modelDigest.health) : modelDigest.health,
            ...(state.planProgress ? { planProgress: state.planProgress } : {}),
          };
          const previous = state.previousDigest?.health;
          const next = digest.health;
          const criticalTransition =
            (next === "stuck" || next === "waiting-on-user") && previous !== next;
          state.previousDigest = digest;
          const recipients = criticalTransition
            ? audience.criticalRecipients(state.sessionKey, state.agentId)
            : audience.recipients(state.sessionKey, state.agentId);
          const delivery = confirmedFinals.has(state)
            ? new Set([...recipients].filter((id) => visibleConnections.has(id)))
            : recipients;
          if (delivery.size > 0) {
            broadcastDigest(digest, delivery, state.agentId);
          }
          return digest;
        });
        if (!acceptedDigest) {
          return;
        }
        await persistAcceptedDigest(state, acceptedDigest, final);
        if (final) {
          dormantRuns.delete(state.runId);
        }
      } catch (error) {
        await withTrackedSession(state, (session) => {
          if (!acceptDigestPublication(session)) {
            return;
          }
          const refused = error instanceof SessionObserverOwnerRefusal;
          state.consecutiveFailures += 1;
          if (refused || state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            if (!refused) {
              observerLog.warn("session observer disabled after consecutive failures", {
                sessionKey: state.sessionKey,
                runId: state.runId,
                consecutiveFailures: state.consecutiveFailures,
                error: formatErrorMessage(error),
              });
            }
            if (final || state.finalPending || state.terminalHealth) {
              retireTerminalState(state);
            } else {
              disableModelForRun(state);
            }
          } else if (final) {
            state.finalPending = true;
          }
        });
      } finally {
        lifecycle.modelSlots.release(state);
        if (lifecycle.isTracked(state)) {
          state.inFlight = false;
          const runFinal = state.finalPending;
          state.finalPending = false;
          if (runFinal) {
            runDigest(state, true);
          } else if (final) {
            lifecycle.dropState(state);
          } else {
            schedule(state);
          }
        }
        for (const waiting of states.values()) {
          if (waiting !== state) {
            if (waiting.finalPending) {
              runDigest(waiting, true);
            } else {
              schedule(waiting);
            }
          }
        }
      }
    });
  };

  function* handleEventSteps(
    event: SessionObserverEvent,
    settledError = false,
    capturedReader?: SessionObserverRead,
  ): SessionObserverEventSteps {
    let reader = capturedReader;
    if (work.disposed) {
      return;
    }
    const lifecyclePhase = event.stream === "lifecycle" ? event.data.phase : undefined;
    const reportedStart = asFiniteNumber(event.data.startedAt);
    const unknownRpcStart =
      lifecyclePhase === "end" && event.data.stopReason === "rpc" && reportedStart === 0;
    const terminal =
      settledError || isDefinitiveRunLifecycle({ phase: lifecyclePhase, data: event.data });
    if (lifecyclePhase === "error" && !terminal) {
      clearPendingTerminalError(event.runId);
      const timer = setTimeout(() => {
        if (reader) {
          work.background(() => work.handleEventAsync(event, true, reader));
        } else {
          work.handleEvent(event, true);
        }
      }, AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
      pendingTerminalErrors.set(event.runId, timer);
      return;
    }
    if (terminal || lifecyclePhase === "start") {
      clearPendingTerminalError(event.runId);
    }
    if (terminalRuns.has(event.runId) || (!terminal && parkCancellation(event.runId))) {
      return;
    }
    if (supersededRuns.has(event.runId)) {
      if (terminal) {
        markSessionObserverRunSuperseded(terminalRuns, event.runId, event.ts);
        contextlessTerminalRuns.delete(event.runId);
        supersededRuns.delete(event.runId);
        dormantRuns.delete(event.runId);
        pendingTerminalRuns.delete(event.runId);
        disabledRuns.delete(event.runId);
      }
      return;
    }
    if (contextlessTerminalRuns.has(event.runId) && !terminal) {
      return;
    }
    const eventSessionKey = event.sessionKey?.trim();
    const eventAgentId = event.agentId?.trim();
    let knownRun: SessionObserverState | DormantSessionObserverRun | undefined;
    if (terminal && (!eventSessionKey || !eventAgentId)) {
      for (const candidate of states.values()) {
        if (candidate.runId === event.runId) {
          knownRun = candidate;
          break;
        }
      }
      knownRun ??= pendingTerminalRuns.get(event.runId) ?? dormantRuns.get(event.runId);
    }
    const sessionKey = eventSessionKey || knownRun?.sessionKey;
    if (!sessionKey) {
      if (terminal) {
        markSessionObserverRunSuperseded(contextlessTerminalRuns, event.runId, event.ts);
      }
      return;
    }
    const agentId = eventAgentId || knownRun?.agentId;
    reader ??= knownRun?.reader;
    if (terminal) {
      contextlessTerminalRuns.delete(event.runId);
      if (!settledError) {
        markSessionObserverRunSuperseded(terminalRuns, event.runId, event.ts);
      }
    }
    const primary = terminal && agentId ? deps.observedCancellationSave?.(event) : undefined;
    if (primary && agentId) {
      const scope = resolveSessionSubscriptionKey(sessionKey, agentId);
      const active = states.get(scope);
      if (active && active.runId !== event.runId) {
        pendingTerminalRuns.delete(event.runId);
        dormantRuns.delete(event.runId);
        disabledRuns.delete(event.runId);
        return;
      }
      if (active) {
        const retained = createDormantSessionObserverRun(active);
        pendingTerminalRuns.set(event.runId, retained);
        const accepted = acceptedCancellations.get(event.runId);
        if (accepted?.event === event) {
          accepted.retained = retained;
        }
        dormantRuns.delete(event.runId);
        lifecycle.dropState(active);
      } else {
        parkCancellation(event.runId);
      }
      const retained = pendingTerminalRuns.get(event.runId);
      const firstStop =
        !retained &&
        !dormantRuns.has(event.runId) &&
        Boolean(event.sessionId?.trim()) &&
        !work.resetting.has(scope) &&
        audience.classify(sessionKey, agentId) === "direct";
      if (firstStop) {
        pendingFirstStops.set(scope, event);
      }
      const current = runStillCurrent(event.runId, sessionKey, agentId);
      const stillCurrent = () =>
        !work.closing &&
        current() &&
        (!firstStop || pendingFirstStops.get(scope) === event) &&
        pendingTerminalRuns.get(event.runId) === retained &&
        !work.resetting.has(scope);
      const discard = (saveRejected = false) => {
        if (pendingFirstStops.get(scope) === event) {
          pendingFirstStops.delete(scope);
        }
        if (retained && pendingTerminalRuns.get(event.runId) === retained) {
          if (saveRejected) {
            rememberSessionObserverRevisionFloor(
              revisionFloors,
              scope,
              snapshotSessionObserverRevisionFloor(retained),
            );
          }
          pendingTerminalRuns.delete(event.runId);
        }
      };
      const notes = acceptedCancellations.get(event.runId)?.finalNotes;
      if (reader) {
        reader = bindSavedStopReader(retained?.reader ?? reader, event, retained);
      }
      yield { cancellation: primary, stillCurrent, discard };
      if (!reader) {
        discard();
        return;
      }
      if (
        (retained || firstStop) &&
        audience.classify(sessionKey, agentId) === "direct" &&
        !disabledRuns.has(event.runId)
      ) {
        const session = yield { sessionKey, agentId, reader };
        if (
          !stillCurrent() ||
          !session ||
          (retained && !isSameSessionObserverLifecycle(retained, session)) ||
          (event.sessionId !== undefined && event.sessionId !== session.sessionId)
        ) {
          discard();
          return;
        }
        const startedAt = Math.min(
          unknownRpcStart ? Infinity : (reportedStart ?? Infinity),
          asFiniteNumber(retained?.startedAt) ?? Infinity,
          resolveSavedStopStart(session, event.runId) ?? Infinity,
        );
        const longRun =
          (asFiniteNumber(event.data.endedAt) ?? event.ts) - startedAt >= FINAL_DIGEST_MIN_RUN_MS;
        const route =
          (retained?.previousDigest?.runId === event.runId ? notes?.length : longRun) &&
          audience.classify(sessionKey, agentId) === "direct" &&
          deps.getConfig().gateway?.controlUi?.sessionObserver !== false &&
          (session.observerDigest?.runId !== event.runId ||
            (retained && notes?.length && session.observerDigest.revision <= retained.revision))
            ? lifecycle.admissionRoute(scope, agentId, session, true, false)
            : undefined;
        if (route?.utilityModelRef) {
          discard();
          if (retained) {
            dormantRuns.set(event.runId, retained);
          }
          const state = lifecycle.admit(event, sessionKey, agentId, session);
          Object.assign(state, route, {
            reader,
            startedAt,
          });
          if (notes) {
            state.notes = notes;
            state.noteSequence = notes.at(-1)?.sequence ?? 0;
            state.noteBytes = notes.reduce((sum, note) => sum + note.bytes, 0);
          }
          noteSessionActivityEvent(state, event);
          state.terminalHealth = terminalHealthFor(event);
          confirmedFinals.set(state, { event, first: !retained });
          runDigest(state, true);
          return;
        }
      }
      work.background(async () => {
        try {
          await synthesizeTerminalDigest({
            event,
            reader,
            retained: retained && { ...retained, reader },
            stillCurrent,
          });
        } finally {
          discard();
          disabledRuns.delete(event.runId);
        }
      });
      return;
    }
    const retained = pendingTerminalRuns.get(event.runId);
    if (retained) {
      pendingTerminalRuns.delete(event.runId);
      rememberSessionObserverDormantRun(dormantRuns, revisionFloors, retained);
    }
    const isPreamble = event.stream === "item" && event.data.kind === "preamble";
    if (!agentId) {
      if (terminal) {
        work.background(() => synthesizeTerminalDigest({ event, reader }));
        dormantRuns.delete(event.runId);
        disabledRuns.delete(event.runId);
      }
      return;
    }
    const currentAudience = audience.classify(sessionKey, agentId);
    const scopeKey = resolveSessionSubscriptionKey(sessionKey, agentId);
    if (terminal && audience.recipients(sessionKey, agentId).size === 0) {
      work.background(() =>
        synthesizeTerminalDigest({ event, state: states.get(scopeKey), reader }),
      );
      dormantRuns.delete(event.runId);
      disabledRuns.delete(event.runId);
      return;
    }
    const isRunStart = event.stream === "lifecycle" && event.data.phase === "start";
    let state = states.get(scopeKey);
    let session: ReturnType<typeof readSession> = undefined;
    let admissionRoute: ReturnType<typeof lifecycle.admissionRoute>;
    let utilityModelRef: string | undefined;
    const watchesModel = currentAudience === "direct" && !disabledRuns.has(event.runId);
    if (!state || state.runId !== event.runId) {
      const cfg = deps.getConfig();
      const observesSession =
        currentAudience !== "none" && cfg.gateway?.controlUi?.sessionObserver !== false;
      const mayAdmit =
        observesSession &&
        (isPreamble || (watchesModel && lifecycle.mayUseModel(scopeKey, agentId, event)));
      if (isRunStart || mayAdmit) {
        session = yield { sessionKey, agentId, reader };
        lifecycle.retireObsolete(scopeKey, session);
        if (
          !session ||
          (event.sessionId !== undefined && event.sessionId !== session.sessionId) ||
          supersededRuns.has(event.runId)
        ) {
          return;
        }
        state = states.get(scopeKey);
        if (mayAdmit) {
          admissionRoute = lifecycle.admissionRoute(
            scopeKey,
            agentId,
            session,
            watchesModel,
            isPreamble,
          );
        }
      }
    }
    const firstStop = pendingFirstStops.get(scopeKey);
    if (
      firstStop &&
      firstStop.runId !== event.runId &&
      (isRunStart || (isPreamble && admissionRoute))
    ) {
      pendingFirstStops.delete(scopeKey);
    }
    let revisionFloor = revisionFloors.get(scopeKey);
    if (state && state.runId !== event.runId) {
      const candidate = snapshotSessionObserverRevisionFloor(state);
      if (!revisionFloor || candidate.revision > revisionFloor.revision) {
        revisionFloor = candidate;
      }
      const supersededRunId = state.runId;
      clearPendingTerminalError(supersededRunId);
      if (isRunStart || (isPreamble && admissionRoute && confirmedFinals.has(state))) {
        markSessionObserverRunSuperseded(supersededRuns, supersededRunId, event.ts);
      }
      suspendState(state);
      if (isRunStart) {
        dormantRuns.delete(supersededRunId);
      }
      state = undefined;
    }
    if (!state) {
      const superseded = [...dormantRuns.values(), ...pendingTerminalRuns.values()]
        .filter(
          (run) =>
            resolveSessionSubscriptionKey(run.sessionKey, run.agentId) === scopeKey &&
            isSameSessionObserverLifecycle(run, session) &&
            run.runId !== event.runId,
        )
        .toSorted(
          (left, right) => right.revision - left.revision || left.runId.localeCompare(right.runId),
        );
      const latest = superseded[0];
      if (latest && (!revisionFloor || latest.revision > revisionFloor.revision)) {
        revisionFloor = snapshotSessionObserverRevisionFloor(latest);
      }
      if (isRunStart) {
        if (revisionFloor) {
          rememberSessionObserverRevisionFloor(revisionFloors, scopeKey, revisionFloor);
          const previousRunId = revisionFloor.previousDigest?.runId;
          if (previousRunId && previousRunId !== event.runId) {
            markSessionObserverRunSuperseded(supersededRuns, previousRunId, event.ts);
          }
        }
      }
      for (const run of superseded) {
        if (
          isRunStart ||
          (isPreamble && admissionRoute && pendingTerminalRuns.get(run.runId) === run)
        ) {
          markSessionObserverRunSuperseded(supersededRuns, run.runId, event.ts);
          clearPendingTerminalError(run.runId);
          dormantRuns.delete(run.runId);
          pendingTerminalRuns.delete(run.runId);
        }
      }
    }
    if (
      state &&
      (currentAudience === "none" || deps.getConfig().gateway?.controlUi?.sessionObserver === false)
    ) {
      suspendState(state);
      state = undefined;
    }
    if (!state && admissionRoute && session) {
      const admissionEvent = unknownRpcStart
        ? {
            ...event,
            data: { ...event.data, startedAt: asFiniteNumber(session.startedAt) || event.ts },
          }
        : event;
      state = lifecycle.admit(admissionEvent, sessionKey, agentId, session);
      state.reader = reader;
      state.sessionPrimary = admissionRoute.sessionPrimary;
      state.sessionSelection = admissionRoute.sessionSelection;
      utilityModelRef = admissionRoute.utilityModelRef;
    } else if (state && watchesModel && !state.terminalHealth) {
      utilityModelRef = lifecycle.claimModel(state);
    }
    if (!state) {
      if (terminal) {
        work.background(() => synthesizeTerminalDigest({ event, reader }));
        dormantRuns.delete(event.runId);
        disabledRuns.delete(event.runId);
      }
      return;
    }
    if (state.terminalHealth) {
      return;
    }
    if (
      revisionFloor &&
      isSameSessionObserverLifecycle(revisionFloor, state) &&
      revisionFloor.revision > state.revision
    ) {
      state.revision = revisionFloor.revision;
      state.previousDigest = resolveSessionObserverDigestForLifecycle(
        revisionFloor.previousDigest,
        state,
      );
    }
    revisionFloors.delete(scopeKey);
    if (state.utilityModelRef !== utilityModelRef) {
      state.activeController?.abort();
      state.preparedPromise = undefined;
      state.utilityModelRef = utilityModelRef;
      state.consecutiveFailures = 0;
    }
    state.lastActivityAt = event.ts;
    if (!unknownRpcStart && reportedStart !== undefined) {
      state.startedAt = Math.min(state.startedAt, reportedStart);
    }
    noteSessionActivityEvent(state, event);
    const preamble = preamblePublisher.handle(state, event);
    if (typeof preamble === "object") {
      yield { work: preamble };
    }
    if (terminal) {
      if (!state.terminalHealth) {
        state.activeController?.abort();
      }
      const flush = preamblePublisher.flush(state);
      if (flush) {
        yield { work: flush };
      }
      preamblePublisher.clear(state);
      state.terminalHealth = terminalHealthFor(event);
      disabledRuns.delete(event.runId);
      const endedAt = asFiniteNumber(event.data.endedAt) ?? Date.now();
      const hasRunDigest = state.previousDigest?.runId === state.runId;
      if (!hasRunDigest && endedAt - state.startedAt < FINAL_DIGEST_MIN_RUN_MS) {
        dormantRuns.delete(state.runId);
        lifecycle.dropState(state);
        return;
      }
      runDigest(state, true);
      return;
    }
    schedule(state, currentAudience);
  }

  return {
    handleEvent: work.handleEvent,
    handleEventAsync: work.handleEventAsync,
    setConnectionVisibility(connId, visible) {
      if (visible) {
        visibleConnections.add(connId);
        return;
      }
      visibleConnections.delete(connId);
      audienceLifecycle.reconcileAll();
    },
    removeConnection(connId) {
      if (visibleConnections.delete(connId)) {
        audienceLifecycle.reconcileAll();
      }
    },
    getCompanionSnapshot: companionReader.readSync,
    getCompanionSnapshotAsync: work.getCompanionSnapshotAsync,
    dispose: work.dispose,
    disposeAsync: work.disposeAsync,
  };
}
