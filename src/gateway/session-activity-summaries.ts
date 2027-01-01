import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionActivitySummary as ActivitySummaryView } from "../../packages/gateway-protocol/src/schema/sessions-activity-summary.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { isDefinitiveRunLifecycle } from "../agents/agent-run-terminal-outcome.js";
import { resolveAgentEntry } from "../agents/agent-scope-config.js";
import { resolveModelFallbackError } from "../agents/failover-error.js";
import { findErrorProperty } from "../agents/failover/error.js";
import {
  hasLongWindowRateLimitEvidence,
  resolveRetryAfterMs,
} from "../agents/failover/retry-evidence.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../agents/prepared-model-catalog.js";
import type { PreparedModelRuntimeSnapshot } from "../agents/prepared-model-runtime.types.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION,
  readSessionActivitySummary,
  type SessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import { isPrivateOrIncognitoEntry } from "../config/sessions/private-session.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { computeBackoff } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduledJob, GatewayScheduler } from "../infra/gateway-scheduler.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { PluginStateStoreError } from "../plugin-state/plugin-state-error.js";
import {
  isCronSessionKey,
  isIncognitoSessionKey,
  isSubagentSessionKey,
} from "../routing/session-key.js";
import { isSessionMutationActive } from "../sessions/session-controller.lifecycle.js";
import {
  onSessionIdentityMutation,
  type SessionLifecycleEvent,
} from "../sessions/session-lifecycle-events.js";
import { AsyncWorkScope, getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveVisibleActiveSessionRunState } from "./server-methods/session-active-runs.js";
import type { GatewayContextResolver } from "./server-methods/shared-types.js";
import { createActivitySummaryAuthority } from "./session-activity-summary-authority.js";
import {
  beginActivitySummaryCompletion,
  type PendingSessionActivitySummaryCompletion,
  type SessionActivitySummaryCompletion,
} from "./session-activity-summary-completion.js";
import {
  projectActivitySummaryEntry,
  subscribeActivitySummaryEntryReceipts,
} from "./session-activity-summary-entry-receipts.js";
import { ACTIVITY_RECAP_SYSTEM_PROMPT } from "./session-activity-summary-prompt.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";
import {
  activitySummaryScope,
  createActivitySummaryStorePaths,
  prepareSessionActivitySummaryView,
  projectSessionActivitySummary,
  resolveActivitySummaryEventTarget,
  sessionActivitySummaryOwnerIsCurrent,
  setSessionActivitySummaryState,
  type ActivitySummaryTarget,
} from "./session-activity-summary-state.js";
import { readSessionListSelectionFacts } from "./session-list-target.js";
import type { SessionObserverEvent } from "./session-observer-contract.js";
import { defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  inPublishedSessionUtilityScope,
  prepareSessionUtilityRoute,
  sessionUtilityConfigRevision,
} from "./session-utility-route.js";

const log = createSubsystemLogger("gateway/activity-summary");
const RETRY_MS = 120_000;
const MAX_TRACKED = 256;
const MAX_RETRIES = 3;
const RETRY_BACKOFF = { initialMs: 30_000, maxMs: RETRY_MS, factor: 2, jitter: 0.2 };
const MAX_CALLS_PER_HOUR = 40;
const HOUR_MS = 3_600_000;
const DEFAULT_RECAP_TIMEOUT_SECONDS = 20;
const OMISSION_NOTICE = "(Some oversized messages were omitted.)";

type RecapTarget = { agentId: string; sessionKey: string; sessionId: string; storePath: string };

type Tracked = ActivitySummaryTarget & {
  sessionId: string;
  entry: ReturnType<typeof projectActivitySummaryEntry>;
  lifecycleRevision?: string;
  storePath: string;
  readyAt: number;
  retryPending: boolean;
  failures: number;
  active?: {
    target: RecapTarget;
    operator?: AdmittedRunOperatorAuthority;
    controller: AbortController;
  };
  inFlight: boolean;
  dirty: boolean;
  retryAt: number;
  windowStart: number;
  calls: number;
  completion?: PendingSessionActivitySummaryCompletion;
};
class ActivitySummaryCancelledError extends Error {
  constructor(readonly state: "stale" | "unavailable" = "stale") {
    super(
      state === "unavailable" ? "Activity recap access ended" : "Activity recap lifecycle changed",
    );
    this.name = "AbortError";
  }
}

export type SessionActivitySummaryService = {
  stopMatching(
    startedBy: (target: RecapTarget, operator: AdmittedRunOperatorAuthority) => boolean,
  ): void;
  beginCompletion(
    target: { key: string; agentId?: string; storePath: string },
    entry: SessionEntry | undefined,
  ): SessionActivitySummaryCompletion | undefined;
  ensure(target: ActivitySummaryTarget, entry?: SessionEntry): Promise<ActivitySummaryView>;
  handleEvent: (event: SessionObserverEvent) => void;
  handleLifecycle: (event: SessionLifecycleEvent) => void;
  dispose: () => Promise<void>;
};

export function createSessionActivitySummaries(deps: {
  scheduler: GatewayScheduler;
  getConfig: () => OpenClawConfig;
  resolveGatewayContext?: GatewayContextResolver;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  onChanged: (target: ActivitySummaryTarget & { storePath: string }) => void;
}): SessionActivitySummaryService {
  const states = new Map<string, Tracked>();
  const stopDiscovery = new AbortController();
  const pendingRoutes = new Map<
    string,
    {
      runEnded: boolean;
      load: NonNullable<PreparedModelRuntimeSnapshot["loadNativeModelCatalog"]>;
      target: ActivitySummaryTarget;
      storePath: string;
    }
  >();
  const queue: Tracked[] = [];
  const running = new Set<Promise<void>>();
  const admissions = new Set<Promise<unknown>>();
  const modelBackoffs = new Map<string, { until: number; failures: number }>();
  let pumpJob: GatewayScheduledJob | undefined;
  const owner = Symbol("activity-summary-owner");
  let disposed = false;
  const now = () => deps.scheduler.now();
  const prepareRoute = (agentId: string, entry: SessionEntry) => {
    const cfg = deps.getConfig();
    return sessionUtilityConfigRevision(cfg)
      ? prepareSessionUtilityRoute(cfg, agentId, entry)
      : inPublishedSessionUtilityScope(() => prepareSessionUtilityRoute(cfg, agentId, entry));
  };
  const storePathFor = createActivitySummaryStorePaths(deps.getConfig);
  const scope = (target: ActivitySummaryTarget) => ({
    agentId: target.agentId,
    sessionKey: target.key,
    storePath: storePathFor(target.agentId),
  });
  const isActive = (state: Tracked) =>
    resolveVisibleActiveSessionRunState({
      ...state,
      requestedKey: state.key,
      canonicalKey: state.key,
    }).active;
  const current = (state: Tracked) =>
    !disposed &&
    states.get(activitySummaryScope(state)) === state &&
    sessionActivitySummaryOwnerIsCurrent(state, owner) &&
    storePathFor(state.agentId) === state.storePath;
  const publish = (state: Tracked, value: ActivitySummaryView["state"], force = false) => {
    if (!current(state)) {
      return;
    }
    if (
      setSessionActivitySummaryState(
        state,
        owner,
        {
          sessionId: state.sessionId,
          storePath: state.storePath,
          lifecycleRevision: state.lifecycleRevision,
          state: value,
        },
        force,
      )
    ) {
      deps.onChanged(state);
    }
  };
  const drop = (state: Tracked) => {
    state.active?.controller.abort(new ActivitySummaryCancelledError());
    state.completion?.release();
    states.delete(activitySummaryScope(state));
    const index = queue.indexOf(state);
    if (index >= 0) {
      queue.splice(index, 1);
    }
    setSessionActivitySummaryState(state, owner);
  };
  const reserveSlot = (ready: boolean) => {
    if (states.size + pendingRoutes.size < MAX_TRACKED) {
      return true;
    }
    const evictable = [...states.values()].find(
      (candidate) => !candidate.inFlight && !queue.includes(candidate),
    );
    if (evictable) {
      drop(evictable);
      return true;
    }
    const oldest = pendingRoutes.entries().next().value;
    if (!ready || !oldest) {
      return false;
    }
    const [key, { target, storePath }] = oldest;
    pendingRoutes.delete(key);
    deps.onChanged({ ...target, storePath });
    return true;
  };
  const canTrack = (target: ActivitySummaryTarget) =>
    !disposed &&
    !isCronSessionKey(target.key) &&
    !isSubagentSessionKey(target.key) &&
    !isIncognitoSessionKey(target.key) &&
    readUtilityModelSetting(deps.getConfig(), target.agentId).kind !== "disabled";
  const eligible = (target: ActivitySummaryTarget, entry?: SessionEntry): entry is SessionEntry =>
    Boolean(
      entry?.sessionId &&
      canTrack(target) &&
      !entry.initializationPending &&
      !isPrivateOrIncognitoEntry(entry) &&
      !entry.heartbeatIsolatedBaseSessionKey &&
      !readSessionListSelectionFacts(target.key, entry).isSubagent,
    );
  const admit = (
    target: ActivitySummaryTarget,
    entry: SessionEntry | undefined,
    storePath = scope(target).storePath,
  ): Tracked | undefined => {
    if (!eligible(target, entry) || !prepareRoute(target.agentId, entry).ref) {
      return undefined;
    }
    const key = activitySummaryScope(target);
    pendingRoutes.delete(key);
    let state = states.get(key);
    if (
      state &&
      (state.sessionId !== entry.sessionId ||
        state.lifecycleRevision !== entry.lifecycleRevision ||
        state.storePath !== storePath)
    ) {
      drop(state);
      state = undefined;
    }
    if (state) {
      return state;
    }
    if (!reserveSlot(true)) {
      return undefined;
    }
    state = {
      ...target,
      entry: projectActivitySummaryEntry(entry),
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
      storePath,
      readyAt: 0,
      retryPending: false,
      failures: 0,
      inFlight: false,
      dirty: false,
      retryAt: 0,
      windowStart: now(),
      calls: 0,
    };
    states.set(key, state);
    setSessionActivitySummaryState(state, owner, {
      sessionId: state.sessionId,
      storePath: state.storePath,
      lifecycleRevision: state.lifecycleRevision,
      state: "stale",
    });
    return state;
  };
  const assertCurrentEntry = (state: Tracked, entry: SessionEntry | undefined) => {
    if (
      !entry ||
      entry.initializationPending ||
      readSessionListSelectionFacts(state.key, entry).isSubagent ||
      entry.sessionId !== state.sessionId ||
      entry.lifecycleRevision !== state.lifecycleRevision
    ) {
      throw new ActivitySummaryCancelledError();
    }
  };
  const schedule = (state: Tracked) => {
    if (!current(state)) {
      return;
    }
    state.dirty = true;
    if (state.inFlight) {
      return;
    }
    if (!queue.includes(state) && !state.retryPending && state.retryAt <= now()) {
      state.retryAt = 0;
      state.failures = 0;
    }
    if (state.retryAt > now() && !state.retryPending) {
      publish(state, "unavailable");
      return;
    }
    if (now() - state.windowStart >= HOUR_MS) {
      state.windowStart = now();
      state.calls = 0;
    }
    state.readyAt = Math.max(
      now(),
      state.retryAt,
      state.calls >= MAX_CALLS_PER_HOUR ? state.windowStart + HOUR_MS : 0,
    );
    if (!readSessionActivitySummary(state.entry) || state.readyAt > now()) {
      publish(state, "updating");
    }
    if (!queue.includes(state)) {
      queue.push(state);
    }
    pump();
  };
  const run = async (state: Tracked, route: ReturnType<typeof prepareRoute>) => {
    state.inFlight = true;
    state.dirty = false;
    state.retryPending = false;
    state.retryAt = 0;
    if (now() - state.windowStart >= HOUR_MS) {
      state.windowStart = now();
      state.calls = 0;
    }
    const { ref } = route;
    const callsBeforeRun = state.calls;
    const priorBackoff = ref ? modelBackoffs.get(ref) : undefined;
    let authority: ReturnType<typeof createActivitySummaryAuthority> | undefined;
    let partial = false;
    const ownedWork = new AsyncWorkScope();
    try {
      if (!ref) {
        publish(state, "unavailable");
        return;
      }
      const entry = state.entry;
      const assertCurrent = () => {
        state.active?.controller.signal.throwIfAborted();
        if (
          !current(state) ||
          isSessionMutationActive(state.storePath, [state.key, state.sessionId])
        ) {
          throw new ActivitySummaryCancelledError();
        }
      };
      const recapAuthority = createActivitySummaryAuthority({
        agentId: state.agentId,
        session: {
          context: deps.resolveGatewayContext?.(),
          sessionKey: state.key,
          sessionId: state.sessionId,
          storePath: state.storePath,
        },
        getEntry: () => state.entry,
        getConfig: deps.getConfig,
        assertCurrent,
      });
      authority = recapAuthority;
      const source = await readActivitySummarySource({
        cfg: deps.getConfig(),
        scope: { ...scope(state), sessionId: state.sessionId },
        previous: readSessionActivitySummary(state.entry),
        assertCurrent,
      });
      if (!source) {
        state.dirty = true;
        return;
      }
      const { previous, snapshot, watermark, covered, page, omitted, notes } = source;
      const restyle =
        previous && (previous.formatRevision ?? 1) < ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION;
      if (
        previous &&
        previous.formatRevision === ACTIVITY_SUMMARY_FORMAT_REVISION &&
        previous.omittedContent === omitted &&
        previous.coveredMessages === snapshot.totalMessages &&
        previous.maxSeq === watermark.maxSeq &&
        previous.generation === watermark.generation
      ) {
        publish(state, "current");
        return;
      }
      let text = previous?.text ?? "";
      if (text.endsWith(OMISSION_NOTICE)) {
        text = text.slice(0, -OMISSION_NOTICE.length).trimEnd();
      }
      const work = notes.length > 0 || Boolean(restyle && text);
      const admission = await recapAuthority.prepare(work ? entry : undefined);
      if (admission.refused) {
        publish(state, "unavailable");
        return;
      }
      const cfg = admission.config;
      const controller = new AbortController();
      state.active = {
        controller,
        operator: admission.operatorAuthority,
        target: {
          agentId: state.agentId,
          sessionKey: state.key,
          sessionId: state.sessionId,
          storePath: admission.storePath ?? state.storePath,
        },
      };
      publish(state, "updating");
      if (work) {
        const timeoutMs =
          (resolveAgentEntry(cfg, state.agentId)?.activityRecapTimeoutSeconds ??
            cfg.agents?.defaults?.activityRecapTimeoutSeconds ??
            DEFAULT_RECAP_TIMEOUT_SECONDS) * 1_000;
        const timer = setTimeout(
          () => controller.abort(new Error("Activity recap timed out")),
          timeoutMs,
        );
        try {
          const assertRequestCurrent = () => {
            if (state.active?.controller !== controller) {
              throw new ActivitySummaryCancelledError();
            }
            assertCurrent();
            assertCurrentEntry(state, state.entry);
          };
          const execute = async () => {
            const { hasAvailableUtilityCompletionAuth } =
              await import("../agents/utility-completion.js");
            assertRequestCurrent();
            const prepared = await defaultPrepareModel({
              cfg,
              agentId: state.agentId,
              modelRef: ref,
              sessionPrimary: route.primary,
              useUtilityModel: true,
            });
            assertRequestCurrent();
            const available = await hasAvailableUtilityCompletionAuth(prepared);
            assertRequestCurrent();
            if (!available) {
              state.retryAt = now() + RETRY_MS;
              publish(state, "unavailable");
              log.info("recap unavailable: no Gateway model credential", {
                agentId: state.agentId,
              });
              return undefined;
            }
            state.calls += 1;
            const result = await defaultCompleteModel({
              ...prepared,
              operatorAuthority: admission.operatorAuthority,
              purpose: "session-activity-summary",
              sessionId: state.sessionId,
              sessionKey: state.key,
              config: cfg,
              systemPrompt: ACTIVITY_RECAP_SYSTEM_PROMPT,
              prompt: JSON.stringify({
                previousRecap: text,
                messages: notes,
                omittedContent: omitted,
              }),
              timeoutMs,
              abortSignal: controller.signal,
              assertCurrent: assertRequestCurrent,
              answerTokenBudget: 240,
              streamParams: { temperature: 0.2 },
              streamParamsMode: "preferred",
            });
            assertRequestCurrent();
            return result.text;
          };
          const completed = await racePromiseWithAbortSignal(
            ownedWork.track(execute),
            controller.signal,
            (signal) => toErrorObject(signal.reason, "Activity recap cancelled"),
          );
          if (completed === undefined) {
            return;
          }
          text = truncateUtf16Safe(completed.replace(/\s+/gu, " ").trim(), 450);
          if (!text) {
            throw new Error("Activity recap returned no visible text");
          }
        } finally {
          clearTimeout(timer);
        }
      }
      if (omitted && text && !text.endsWith(OMISSION_NOTICE)) {
        text = `${truncateUtf16Safe(text, 449 - OMISSION_NOTICE.length)} ${OMISSION_NOTICE}`;
      }
      const summary: SessionActivitySummary = {
        version: 1,
        formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
        text,
        updatedAt: now(),
        sessionId: state.sessionId,
        lifecycleRevision: state.lifecycleRevision,
        generation: snapshot.snapshot.generation ?? null,
        maxSeq: watermark.maxSeq,
        leafEntryId: snapshot.activeLeafEntryId ?? null,
        coveredMessages: covered + page.scannedMessages,
        totalMessages: snapshot.totalMessages,
        omittedContent: omitted,
      };
      assertCurrent();
      const committed =
        (await state.completion?.offer({ summary, signal: controller.signal })) ??
        (await applySessionEntryOperation(
          scope(state),
          { kind: "activity-summary", summary, sessionKey: state.key },
          {
            preserveActivity: true,
            workerGuard: {
              assertCurrent,
            },
          },
        ));
      if (!committed || !current(state)) {
        controller.signal.throwIfAborted();
        state.dirty = true;
        return;
      }
      state.entry = { ...state.entry, activitySummary: committed.activitySummary };
      state.failures = 0;
      if (modelBackoffs.get(ref) === priorBackoff) {
        modelBackoffs.delete(ref);
      }
      partial = summary.coveredMessages < summary.totalMessages;
      publish(state, partial || state.dirty ? "updating" : "current", true);
    } catch (error) {
      if (current(state)) {
        if (error instanceof ActivitySummaryCancelledError) {
          state.dirty = false;
          publish(state, error.state);
          return;
        }
        const failure = resolveModelFallbackError(error);
        const reason = failure.kind === "failover" ? failure.error.reason : undefined;
        const transient =
          (reason === "overloaded" ||
            reason === "server_error" ||
            reason === "timeout" ||
            reason === "rate_limit") &&
          !findErrorProperty(error, (candidate) =>
            hasLongWindowRateLimitEvidence(formatErrorMessage(candidate)) ? true : undefined,
          );
        state.failures += 1;
        const busyRegistration =
          state.calls === callsBeforeRun &&
          error instanceof PluginStateStoreError &&
          error.operation === "register" &&
          error.code === "PLUGIN_STATE_WRITE_FAILED" &&
          isSqliteLockError(error.cause);
        state.retryPending = (transient || busyRegistration) && state.failures <= MAX_RETRIES;
        let delay = RETRY_MS;
        if (transient && ref) {
          const failures = (modelBackoffs.get(ref)?.failures ?? 0) + 1;
          const retryAfter =
            findErrorProperty(error, (candidate) => {
              const direct =
                candidate && typeof candidate === "object"
                  ? Object.getOwnPropertyDescriptor(candidate, "retryAfterMs")?.value
                  : undefined;
              const parsed = resolveRetryAfterMs(formatErrorMessage(candidate), now(), candidate);
              return typeof direct === "number" && direct >= 0
                ? Math.max(direct, parsed ?? 0)
                : parsed;
            }) ?? 0;
          state.retryPending &&= Number.isFinite(retryAfter) && retryAfter <= HOUR_MS;
          delay = Math.max(computeBackoff(RETRY_BACKOFF, failures), retryAfter);
          modelBackoffs.set(ref, { until: now() + delay, failures });
          pruneMapToMaxSize(modelBackoffs, MAX_TRACKED);
        }
        state.retryAt = now() + delay;
        publish(state, state.retryPending ? "updating" : "unavailable");
        log[authority?.operatorOwned ? "info" : "debug"]("Activity recap deferred", {
          agentId: state.agentId,
          error: formatErrorMessage(error),
          retryScheduled: state.retryPending,
        });
      }
    } finally {
      await AsyncWorkScope.runWhenAllIdle(
        () => [ownedWork],
        () => ownedWork.drain(),
      );
      authority?.release();
      state.active = undefined;
      state.inFlight = false;
      if (current(state) && (state.retryPending || (!state.retryAt && (partial || state.dirty)))) {
        schedule(state);
      }
    }
  };
  const pump = () => {
    pumpJob?.cancel();
    pumpJob = undefined;
    if (disposed || deps.scheduler.signal.aborted) {
      return;
    }
    while (running.size < 2 && queue.length) {
      let earliest = Infinity;
      let route: ReturnType<typeof prepareRoute> | undefined;
      const index = queue.findIndex((candidate) => {
        if (!current(candidate)) {
          return true;
        }
        route = prepareRoute(candidate.agentId, candidate.entry);
        const { ref } = route;
        const readyAt = Math.max(candidate.readyAt, ref ? (modelBackoffs.get(ref)?.until ?? 0) : 0);
        earliest = Math.min(earliest, readyAt);
        return readyAt <= now();
      });
      if (index < 0) {
        if (Number.isFinite(earliest)) {
          pumpJob = runInDetachedAsyncContext(() =>
            deps.scheduler.schedule({
              id: "session-activity-summary-pump",
              atMs: earliest,
              run: async () => {
                pump();
                while (running.size > 0) {
                  await Promise.all(running);
                }
              },
            }),
          );
        }
        return;
      }
      const state = queue.splice(index, 1)[0]!;
      if (!route || !current(state)) {
        continue;
      }
      const selected = route;
      const work = trackAsyncWork(() => inPublishedSessionUtilityScope(() => run(state, selected)))
        .catch((error: unknown) => {
          log.debug("Activity recap background work failed", { error: formatErrorMessage(error) });
        })
        .finally(() => {
          running.delete(work);
          if (getAsyncWorkSignal()?.aborted) {
            runInDetachedAsyncContext(pump);
          } else {
            pump();
          }
        });
      running.add(work);
    }
  };
  const eventTarget = (key?: string, agentId?: string) =>
    resolveActivitySummaryEventTarget(deps.getConfig(), key, agentId);
  const unsubscribeIdentity = onSessionIdentityMutation((mutation) => {
    for (const key of mutation.previous.sessionKeys) {
      const id = activitySummaryScope({ key, agentId: mutation.agentId });
      pendingRoutes.delete(id);
      const state = states.get(id);
      if (state) {
        drop(state);
      }
    }
  });
  const unsubscribeFacts = subscribeActivitySummaryEntryReceipts(states, drop);
  const trackAdmission = <T>(work: Promise<T>): Promise<T> => {
    admissions.add(work);
    void work.finally(() => admissions.delete(work)).catch(() => {});
    return work;
  };
  const logAdmissionFailure = (error: unknown) => {
    if (!disposed) {
      log.debug("Activity recap admission failed", { error: formatErrorMessage(error) });
    }
  };
  const ensure = async (
    requested: ActivitySummaryTarget,
    entry: SessionEntry | undefined,
    runEnded = false,
  ) => {
    const target = eventTarget(requested.key, requested.agentId)!;
    if (isCronSessionKey(target.key)) {
      return { state: "unavailable" as const };
    }
    const state = admit(target, entry);
    if (!state && eligible(target, entry)) {
      const runtime = inPublishedSessionUtilityScope(() =>
        getPublishedPreparedModelCatalogOwnerSnapshot({
          config: deps.getConfig(),
          agentId: target.agentId,
        }),
      );
      const catalog = runtime?.readFullModelCatalog?.();
      if (
        catalog?.authoritative === false &&
        !catalog.refreshFailed &&
        runtime?.loadNativeModelCatalog
      ) {
        const storePath = scope(target).storePath;
        const key = activitySummaryScope(target);
        const view = projectSessionActivitySummary({
          ...target,
          cfg: deps.getConfig(),
          entry,
          enabled: false,
        });
        const pending = pendingRoutes.get(key);
        if (!pending && !reserveSlot(false)) {
          return { ...view, state: "unavailable" as const };
        }
        const load = runtime.loadNativeModelCatalog;
        const loading = [...pendingRoutes.values()].some((item) => item.load === load);
        pendingRoutes.set(key, {
          target,
          storePath,
          load,
          runEnded: runEnded || (pending?.storePath === storePath && pending.runEnded),
        });
        if (!loading) {
          const resume = async () => {
            let ready = false;
            try {
              const listed = await racePromiseWithAbortSignal(
                () => load(undefined, { wait: true }),
                stopDiscovery.signal,
              );
              ready = listed.authoritative !== false;
            } finally {
              for (const [id, request] of pendingRoutes) {
                if (request.load !== load) {
                  continue;
                }
                pendingRoutes.delete(id);
                if (disposed || storePathFor(request.target.agentId) !== request.storePath) {
                  continue;
                }
                if (ready) {
                  requestInBackground(request.target, request.runEnded);
                }
                deps.onChanged({ ...request.target, storePath: request.storePath });
              }
            }
          };
          void trackAdmission(runInDetachedAsyncContext(resume)).catch(logAdmissionFailure);
        }
        return { ...view, state: "updating" as const };
      }
    }
    if (runEnded) {
      if (state) {
        schedule(state);
      }
      return { state: state ? "updating" : "unavailable" } as const;
    }
    const readView = await prepareSessionActivitySummaryView({
      ...target,
      cfg: deps.getConfig(),
      entry: state?.entry ?? entry,
      storePath: scope(target).storePath,
      admitted: state !== undefined,
    });
    const canSchedule = state && !isActive(state);
    if (canSchedule && readView().state !== "current") {
      schedule(state);
    }
    const view = readView();
    return canSchedule && view.state === "stale" ? { ...view, state: "updating" as const } : view;
  };
  const requestInBackground = (target: ActivitySummaryTarget | undefined, runEnded = false) => {
    if (!target || !canTrack(target)) {
      return;
    }
    const storePath = scope(target).storePath;
    const consume = (entry: SessionEntry | undefined) => {
      if (storePath !== storePathFor(target.agentId)) {
        return undefined;
      }
      return trackAsyncWork(() => trackAdmission(ensure(target, entry, runEnded))).catch(
        logAdmissionFailure,
      );
    };
    const projection = deps.getSessionRowProjection?.();
    if (projection?.sharingRevision) {
      void consume(projection.sharingTarget(target)?.entry);
      return;
    }
    const retained = states.get(activitySummaryScope(target));
    if (retained?.storePath === storePath) {
      void consume(retained.entry);
      return;
    }
    void runInDetachedAsyncContext(() =>
      trackAdmission(
        readSessionEntryReadOnlyInWorker({ ...scope(target), storePath, projection: "list" }).then(
          consume,
        ),
      ),
    ).catch(logAdmissionFailure);
  };
  return {
    stopMatching(startedBy) {
      for (const state of states.values()) {
        const { active } = state;
        if (active?.operator && startedBy(active.target, active.operator)) {
          active.controller.abort(new ActivitySummaryCancelledError("unavailable"));
          publish(state, "unavailable");
        }
      }
    },
    beginCompletion(requested, entry) {
      const target = eventTarget(requested.key, requested.agentId);
      const state = target && admit(target, entry, requested.storePath);
      return state ? beginActivitySummaryCompletion(state) : undefined;
    },
    ensure,
    handleEvent(event) {
      const runContext = getAgentRunContext(event.runId);
      if (
        event.stream !== "lifecycle" ||
        !isDefinitiveRunLifecycle({ phase: event.data.phase, data: event.data })
      ) {
        return;
      }
      const target = eventTarget(
        event.sessionKey ?? runContext?.sessionKey,
        event.agentId ?? runContext?.agentId,
      );
      if (target) {
        states.get(activitySummaryScope(target))?.completion?.markTerminal();
        requestInBackground(target, true);
      }
    },
    handleLifecycle(event) {
      if (event.reason === "archive" || event.reason === "unarchive") {
        requestInBackground(eventTarget(event.sessionKey, event.agentId));
      }
    },
    async dispose() {
      disposed = true;
      stopDiscovery.abort();
      pumpJob?.cancel();
      pumpJob = undefined;
      modelBackoffs.clear();
      unsubscribeIdentity();
      unsubscribeFacts();
      for (const state of states.values()) {
        drop(state);
      }
      queue.length = 0;
      await Promise.allSettled(admissions);
      await Promise.allSettled(running);
    },
  };
}
