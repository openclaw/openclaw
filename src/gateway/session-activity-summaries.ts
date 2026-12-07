import { isDeepStrictEqual } from "node:util";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionActivitySummary as ActivitySummaryView } from "../../packages/gateway-protocol/src/schema/sessions-activity-summary.js";
import { isDefinitiveRunLifecycle } from "../agents/agent-run-terminal-outcome.js";
import { resolveModelFallbackError } from "../agents/failover-error.js";
import { findErrorProperty } from "../agents/failover/error.js";
import {
  hasLongWindowRateLimitEvidence,
  resolveRetryAfterMs,
} from "../agents/failover/retry-evidence.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../agents/prepared-model-runtime-generation-scope.js";
import { getPreparedModelFactsRevision } from "../agents/prepared-model-runtime.publication-events.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import { serializeConfigResolutionFacts } from "../config/resolution-facts.js";
import { getRuntimeConfigCapture } from "../config/runtime-config-capture-state.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  ACTIVITY_SUMMARY_TEXT_FORMAT_REVISION,
  readSessionActivitySummary,
  type SessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { computeBackoff } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduledJob, GatewayScheduler } from "../infra/gateway-scheduler.js";
import { LruCache } from "../infra/lru-cache.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { runOutsidePluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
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
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveVisibleActiveSessionRunState } from "./server-methods/session-active-runs.js";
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
  activitySummaryModelRef,
  createActivitySummaryStorePaths,
  prepareSessionActivitySummaryView,
  resolveActivitySummaryEventTarget,
  sessionActivitySummaryOwnerIsCurrent,
  setSessionActivitySummaryState,
  type ActivitySummaryTarget,
} from "./session-activity-summary-state.js";
import { readSessionListSelectionFacts } from "./session-list-target.js";
import type { SessionObserverEvent } from "./session-observer-contract.js";
import { defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const log = createSubsystemLogger("gateway/activity-summary");
const RETRY_MS = 120_000;
const MAX_TRACKED = 256;
const MAX_RETRIES = 3;
const RETRY_BACKOFF = { initialMs: 30_000, maxMs: RETRY_MS, factor: 2, jitter: 0.2 };
const MAX_CALLS_PER_HOUR = 40;
const HOUR_MS = 3_600_000;
const MODEL_TIMEOUT_MS = 20_000;
const OMISSION_NOTICE = "(Some oversized messages were omitted.)";

type Tracked = ActivitySummaryTarget & {
  sessionId: string;
  entry: ReturnType<typeof projectActivitySummaryEntry>;
  lifecycleRevision?: string;
  storePath: string;
  readyAt: number;
  retryPending: boolean;
  failures: number;
  controller?: AbortController;
  inFlight: boolean;
  dirty: boolean;
  retryAt: number;
  windowStart: number;
  calls: number;
  completion?: PendingSessionActivitySummaryCompletion;
};
class ActivitySummaryCancelledError extends Error {
  constructor() {
    super("Activity recap lifecycle or utility model changed");
    this.name = "AbortError";
  }
}

const configPublication = (cfg: OpenClawConfig) => {
  const published = runtimeConfigPublication.current;
  return published?.config === cfg ? published.revision : cfg;
};
const routeKey = (agentId: string, entry: SessionEntry) =>
  JSON.stringify([
    agentId,
    entry.providerOverride,
    entry.modelOverride,
    entry.modelOverrideSource,
    entry.modelOverrideRouteResolution,
    entry.modelOverrideFallbackOriginProvider,
    entry.modelOverrideFallbackOriginModel,
    entry.authProfileOverride,
  ]);

function configWithoutRoles(config: OpenClawConfig) {
  const project = (value: OpenClawConfig) => {
    const { gateway, ...cfg } = value;
    const { roles: _roles, ...gatewayConfig } = gateway ?? {};
    return { cfg, gatewayConfig, resolution: serializeConfigResolutionFacts(value) };
  };
  const source = getRuntimeConfigCapture(config)?.source;
  return [project(config), source && source !== config ? project(source) : undefined];
}

const inCurrentModelScope = <T>(run: () => T) =>
  runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(run),
  );

export type SessionActivitySummaryService = {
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
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  onChanged: (target: ActivitySummaryTarget & { storePath: string }) => void;
}): SessionActivitySummaryService {
  const states = new Map<string, Tracked>();
  const queue: Tracked[] = [];
  const running = new Set<Promise<void>>();
  const admissions = new Set<Promise<unknown>>();
  const modelBackoffs = new Map<string, { until: number; failures: number }>();
  let pumpJob: GatewayScheduledJob | undefined;
  const owner = Symbol("activity-summary-owner");
  let disposed = false;
  const now = () => deps.scheduler.now();
  let modelCatalog: number | undefined;
  let modelPublication: object | undefined;
  let modelMetadata: ReturnType<typeof getProcessGatewayPluginMetadataSnapshot>;
  const routes = new LruCache<{
    ref: string | undefined;
    key: string;
    publication: object;
    catalog?: number;
    metadata: typeof modelMetadata;
  }>(MAX_TRACKED);
  const prepareRoute = (agentId: string, entry: SessionEntry) => {
    const cfg = deps.getConfig();
    const publication = configPublication(cfg);
    const catalog = getPreparedModelFactsRevision();
    const metadata = getProcessGatewayPluginMetadataSnapshot();
    if (
      publication !== modelPublication ||
      catalog !== modelCatalog ||
      metadata !== modelMetadata
    ) {
      routes.clear();
      modelPublication = publication;
      modelCatalog = catalog;
      modelMetadata = metadata;
    }
    const key = routeKey(agentId, entry);
    let route = routes.get(key);
    if (!route) {
      const ref = inCurrentModelScope(() => activitySummaryModelRef(cfg, agentId, entry));
      route = {
        ref,
        key,
        publication,
        catalog: readUtilityModelSetting(cfg, agentId).kind === "auto" ? catalog : undefined,
        metadata,
      };
      routes.set(key, route);
    }
    return route;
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
    state.controller?.abort(new ActivitySummaryCancelledError());
    state.completion?.release();
    states.delete(activitySummaryScope(state));
    const index = queue.indexOf(state);
    if (index >= 0) {
      queue.splice(index, 1);
    }
    setSessionActivitySummaryState(state, owner);
  };
  const canTrack = (target: ActivitySummaryTarget) =>
    !disposed &&
    !isCronSessionKey(target.key) &&
    !isSubagentSessionKey(target.key) &&
    !isIncognitoSessionKey(target.key) &&
    readUtilityModelSetting(deps.getConfig(), target.agentId).kind !== "disabled";
  const admit = (
    target: ActivitySummaryTarget,
    entry: SessionEntry | undefined,
    storePath = scope(target).storePath,
  ): Tracked | undefined => {
    if (
      !entry?.sessionId ||
      !canTrack(target) ||
      entry.initializationPending ||
      entry.incognito ||
      entry.heartbeatIsolatedBaseSessionKey ||
      readSessionListSelectionFacts(target.key, entry).isSubagent ||
      !prepareRoute(target.agentId, entry).ref
    ) {
      return undefined;
    }
    const key = activitySummaryScope(target);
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
    if (states.size >= MAX_TRACKED) {
      const evictable = [...states.values()].find(
        (candidate) => !candidate.inFlight && !queue.includes(candidate),
      );
      if (!evictable) {
        return undefined;
      }
      drop(evictable);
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
    // The tracked-session bound also bounds the queue, with at most one entry per session.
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
      let publication = route.publication;
      let admittedConfig: OpenClawConfig | null = null;
      const recapAuthority = createActivitySummaryAuthority({
        agentId: state.agentId,
        getEntry: () => state.entry,
        getConfig: deps.getConfig,
        assertCurrent: () => {
          if (
            !current(state) ||
            // Deletion and reset retain exact-row snapshots across awaited preparation.
            isSessionMutationActive(state.storePath, [state.key, state.sessionId]) ||
            state.controller?.signal.aborted ||
            (route.catalog !== undefined && route.catalog !== getPreparedModelFactsRevision()) ||
            route.metadata !== getProcessGatewayPluginMetadataSnapshot() ||
            (state.entry !== entry && routeKey(state.agentId, state.entry) !== route.key)
          ) {
            throw new ActivitySummaryCancelledError();
          }
          const cfg = deps.getConfig();
          const latest = configPublication(cfg);
          if (latest !== publication) {
            // An admitted operator keeps their role policy across role-only edits.
            const snapshot = latest !== cfg && getRuntimeConfigSnapshot({ capture: true });
            if (
              !admittedConfig ||
              !snapshot ||
              !isDeepStrictEqual(configWithoutRoles(snapshot), configWithoutRoles(admittedConfig))
            ) {
              throw new ActivitySummaryCancelledError();
            }
            publication = latest;
          }
        },
      });
      authority = recapAuthority;
      const source = await readActivitySummarySource({
        scope: { ...scope(state), sessionId: state.sessionId },
        previous: readSessionActivitySummary(state.entry),
        assertCurrent: recapAuthority.assertCurrent,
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
      // The owner's authority gates model work before "updating" or a timer; execution's
      // fallback runner still picks the allowed model from this run's chain.
      const admission = work ? await recapAuthority.prepare(state.entry) : {};
      if (admission.refused) {
        // A refusal is published, never retried; the next activity asks again.
        publish(state, "unavailable");
        return;
      }
      if (
        admission.operatorAuthority &&
        runtimeConfigPublication.current?.config === deps.getConfig()
      ) {
        recapAuthority.assertCurrent();
        admittedConfig = getRuntimeConfigSnapshot({ capture: true });
      }
      publish(state, "updating");
      if (work) {
        const controller = new AbortController();
        state.controller = controller;
        const timer = setTimeout(
          () => controller.abort(new Error("Activity recap timed out")),
          MODEL_TIMEOUT_MS,
        );
        try {
          const assertRequestCurrent = () => {
            if (controller.signal.aborted || state.controller !== controller) {
              throw controller.signal.reason ?? new ActivitySummaryCancelledError();
            }
            recapAuthority.assertCurrent();
            assertCurrentEntry(state, state.entry);
          };
          const execute = async () => {
            const { hasAvailableUtilityCompletionAuth } =
              await import("../agents/utility-completion.js");
            assertRequestCurrent();
            const prepared = await defaultPrepareModel({
              cfg: deps.getConfig(),
              agentId: state.agentId,
              modelRef: ref,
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
              config: deps.getConfig(),
              systemPrompt: ACTIVITY_RECAP_SYSTEM_PROMPT,
              prompt: JSON.stringify({
                previousRecap: text,
                messages: notes,
                omittedContent: omitted,
              }),
              timeoutMs: MODEL_TIMEOUT_MS,
              abortSignal: controller.signal,
              assertCurrent: assertRequestCurrent,
              answerTokenBudget: 240,
              streamParams: { temperature: 0.2 },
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
      recapAuthority.assertCurrent();
      const committed =
        (await state.completion?.offer(summary)) ??
        (await applySessionEntryOperation(
          scope(state),
          { kind: "activity-summary", summary, sessionKey: state.key },
          {
            preserveActivity: true,
            workerGuard: {
              assertCurrent: recapAuthority.assertCurrent,
            },
          },
        ));
      if (!committed || !current(state)) {
        state.dirty = true;
        return;
      }
      state.entry = { ...state.entry, activitySummary: committed.activitySummary };
      state.failures = 0;
      if (modelBackoffs.get(ref) === priorBackoff) {
        modelBackoffs.delete(ref);
      }
      partial = summary.coveredMessages < summary.totalMessages;
      // A concurrent terminal event or rewrite can leave a stale
      // optional recap until refresh. Readers compare its saved source watermark.
      publish(state, partial || state.dirty ? "updating" : "current", true);
    } catch (error) {
      if (current(state)) {
        if (error instanceof ActivitySummaryCancelledError) {
          state.dirty = false;
          publish(state, "stale");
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
        state.retryPending = transient && state.failures <= MAX_RETRIES;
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
          // Long provider retry floors cannot become repeated billable attempts or overflow timers.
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
      // Logical results can precede tracked cleanup. Retain this recap's slot
      // through descendant settlement without draining its caller's scope.
      await AsyncWorkScope.runWhenAllIdle(
        () => [ownedWork],
        () => ownedWork.drain(),
      );
      authority?.release();
      state.controller = undefined;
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
      // Recaps outlive requesting runs, but still owe cleanup to inherited connection work.
      // They select the current plugin generation, never the finished run's retiring one.
      const work = trackAsyncWork(() => inCurrentModelScope(() => run(state, selected)))
        .catch((error: unknown) => {
          log.debug("Activity recap background work failed", { error: formatErrorMessage(error) });
        })
        .finally(() => {
          running.delete(work);
          pump();
        });
      running.add(work);
    }
  };
  const eventTarget = (key?: string, agentId?: string) =>
    resolveActivitySummaryEventTarget(deps.getConfig(), key, agentId);
  const unsubscribeIdentity = onSessionIdentityMutation((mutation) => {
    for (const key of mutation.previous.sessionKeys) {
      const state = states.get(activitySummaryScope({ key, agentId: mutation.agentId }));
      if (state) {
        drop(state);
      }
    }
  });
  const unsubscribeFacts = subscribeActivitySummaryEntryReceipts(states, drop);
  const ensure = async (requested: ActivitySummaryTarget, entry: SessionEntry | undefined) => {
    const target = eventTarget(requested.key, requested.agentId)!;
    if (isCronSessionKey(target.key)) {
      return { state: "unavailable" as const };
    }
    const state = admit(target, entry);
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
  const trackAdmission = <T>(work: Promise<T>): Promise<T> => {
    admissions.add(work);
    void work.finally(() => admissions.delete(work)).catch(() => {});
    return work;
  };
  const logAdmissionFailure = (error: unknown) =>
    log.debug("Activity recap admission failed", { error: formatErrorMessage(error) });
  const requestInBackground = (target: ActivitySummaryTarget | undefined, runEnded = false) => {
    if (!target || !canTrack(target)) {
      return;
    }
    const storePath = scope(target).storePath;
    const consume = (entry: SessionEntry | undefined) => {
      if (!runEnded) {
        return trackAsyncWork(() => trackAdmission(ensure(target, entry))).catch(
          logAdmissionFailure,
        );
      }
      const state = admit(target, entry, storePath);
      return state ? schedule(state) : undefined;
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
      pumpJob?.cancel();
      pumpJob = undefined;
      modelBackoffs.clear();
      unsubscribeIdentity();
      unsubscribeFacts();
      routes.clear();
      for (const state of states.values()) {
        drop(state);
      }
      queue.length = 0;
      await Promise.allSettled(admissions);
      await Promise.allSettled(running);
    },
  };
}
