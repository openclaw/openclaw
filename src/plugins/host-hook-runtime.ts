import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH } from "../../packages/gateway-protocol/src/schema/worker-protocol-constants.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { AgentEventPayload } from "../infra/agent-events.js";
import { touchBoundedSet } from "../infra/map-size.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { withPluginHostCleanupTimeout } from "./host-hook-cleanup-timeout.js";
import {
  isPluginJsonValue,
  normalizePluginHostHookId,
  type PluginAgentEventSubscriptionRegistration,
  type PluginHostCleanupReason,
  type PluginJsonValue,
  type PluginRunContextGetParams,
  type PluginRunContextPatch,
  type PluginSessionSchedulerJobHandle,
  type PluginSessionSchedulerJobRegistration,
} from "./host-hooks.js";
import { runPluginCleanup } from "./plugin-instance-scope.js";
import type { PluginRegistry } from "./registry-types.js";

type PluginRunContextNamespaces = Map<string, PluginJsonValue>;
type PluginRunContextByPlugin = Map<string, PluginRunContextNamespaces>;
type PluginRunContexts = Map<string, PluginRunContextByPlugin>;

type PluginAgentEventSubscriptionContext = Parameters<
  PluginAgentEventSubscriptionRegistration["handle"]
>[1];

type SchedulerJobRecord = {
  job: PluginSessionSchedulerJobRegistration;
  generation: number;
  ownerRegistry?: PluginRegistry;
};

type AgentEventBacklog = { count: number; warned: boolean };

type PluginHostRuntimeState = {
  runContextByRunId: PluginRunContexts;
  schedulerJobsByPlugin: Map<string, Map<string, SchedulerJobRecord>>;
  nextSchedulerJobGeneration: number;
  pendingAgentEventHandlersByRunId: Map<string, Set<Promise<void>>>;
  agentEventBacklogsByPlugin: Map<string, AgentEventBacklog>;
  closedRunIds: Set<string>;
  terminalEventCleanupExpiredRunIds: Set<string>;
};

const PLUGIN_HOST_RUNTIME_STATE_KEY = Symbol.for("openclaw.pluginHostRuntimeState");
const TRACKED_RUN_IDS_MAX = 512;
const PLUGIN_TERMINAL_EVENT_CLEANUP_WAIT_MS = 5_000;
const PLUGIN_AGENT_EVENT_BACKLOG_WARNING_THRESHOLD = 100;
const log = createSubsystemLogger("plugins/host-hooks");

function getPluginHostRuntimeState(): PluginHostRuntimeState {
  return resolveGlobalSingleton<PluginHostRuntimeState>(PLUGIN_HOST_RUNTIME_STATE_KEY, () => ({
    runContextByRunId: new Map(),
    schedulerJobsByPlugin: new Map(),
    nextSchedulerJobGeneration: 1,
    pendingAgentEventHandlersByRunId: new Map(),
    agentEventBacklogsByPlugin: new Map(),
    closedRunIds: new Set(),
    terminalEventCleanupExpiredRunIds: new Set(),
  }));
}

function rememberBoundedRunId(runIds: Set<string>, runId: string): void {
  touchBoundedSet(runIds, runId, TRACKED_RUN_IDS_MAX);
}

function trackAgentEventHandler(
  runId: string,
  pluginId: string,
  stream: string,
  pending: Promise<void>,
): void {
  const state = getPluginHostRuntimeState();
  const handlers = state.pendingAgentEventHandlersByRunId.get(runId) ?? new Set();
  handlers.add(pending);
  state.pendingAgentEventHandlersByRunId.set(runId, handlers);
  let backlog = state.agentEventBacklogsByPlugin.get(pluginId);
  if (!backlog) {
    backlog = { count: 0, warned: false };
    state.agentEventBacklogsByPlugin.set(pluginId, backlog);
  }
  backlog.count++;
  void pending.finally(() => {
    handlers.delete(pending);
    if (
      handlers.size === 0 &&
      getPluginHostRuntimeState().pendingAgentEventHandlersByRunId.get(runId) === handlers
    ) {
      state.pendingAgentEventHandlersByRunId.delete(runId);
    }
    if (--backlog.count === 0 && state.agentEventBacklogsByPlugin.get(pluginId) === backlog) {
      state.agentEventBacklogsByPlugin.delete(pluginId);
    }
  });
  if (backlog.count > PLUGIN_AGENT_EVENT_BACKLOG_WARNING_THRESHOLD && !backlog.warned) {
    backlog.warned = true;
    log.warn(
      `plugin agent event subscriptions backed up: plugin=${pluginId} stream=${stream} pending=${backlog.count}`,
    );
  }
}

async function waitForLiveTerminalEventHandlers(runId: string): Promise<"settled"> {
  for (;;) {
    const pendingHandlers = getPluginHostRuntimeState().pendingAgentEventHandlersByRunId.get(runId);
    if (!pendingHandlers || pendingHandlers.size === 0) {
      return "settled";
    }
    await Promise.allSettled(pendingHandlers);
  }
}

async function waitForTerminalEventHandlers(runId: string): Promise<void> {
  const settled = waitForLiveTerminalEventHandlers(runId);
  // Promise.race bounds the host wait; JavaScript cannot cancel the plugin
  // promises themselves, so timeout also marks the run expired to block late
  // run-context resurrection by handlers that eventually settle.
  await raceWithTimeout(
    settled,
    PLUGIN_TERMINAL_EVENT_CLEANUP_WAIT_MS,
    () => {
      rememberBoundedRunId(getPluginHostRuntimeState().terminalEventCleanupExpiredRunIds, runId);
      getPluginHostRuntimeState().pendingAgentEventHandlersByRunId.delete(runId);
      log.warn(
        `plugin terminal agent event subscriptions still running after ${PLUGIN_TERMINAL_EVENT_CLEANUP_WAIT_MS}ms; clearing run context without waiting for them to settle`,
      );
    },
    { ref: false },
  );
}

/** Stores JSON-compatible plugin run context for one run/plugin/namespace tuple. */
export function setPluginRunContext(params: {
  pluginId: string;
  patch: PluginRunContextPatch;
  allowClosedRun?: boolean;
}): boolean {
  const runId = normalizeOptionalString(params.patch.runId);
  const namespace = normalizePluginHostHookId(params.patch.namespace);
  if (!runId || !namespace) {
    return false;
  }
  if (!params.allowClosedRun && getPluginHostRuntimeState().closedRunIds.has(runId)) {
    return false;
  }
  // Only an explicit `unset: true` deletes the run-context entry — silently
  // treating an accidentally-omitted `value` as a clear is surprising and
  // diverges from the stricter `sessions.pluginPatch` semantics.
  if (params.patch.unset === true) {
    clearPluginRunContext({
      pluginId: params.pluginId,
      runId,
      namespace,
    });
    return true;
  }
  if (params.patch.value === undefined || !isPluginJsonValue(params.patch.value)) {
    return false;
  }
  const contexts = getPluginHostRuntimeState().runContextByRunId;
  const byPlugin = contexts.get(runId) ?? new Map<string, PluginRunContextNamespaces>();
  contexts.set(runId, byPlugin);
  const namespaces = byPlugin.get(params.pluginId) ?? new Map<string, PluginJsonValue>();
  byPlugin.set(params.pluginId, namespaces);
  namespaces.set(namespace, structuredClone(params.patch.value));
  return true;
}

/** Reads previously stored plugin run context for one run/plugin/namespace tuple. */
export function getPluginRunContext(params: {
  pluginId: string;
  get: PluginRunContextGetParams;
}): PluginJsonValue | undefined {
  const runId = normalizeOptionalString(params.get.runId);
  const namespace = normalizePluginHostHookId(params.get.namespace);
  if (!runId || !namespace) {
    return undefined;
  }
  const contexts = getPluginHostRuntimeState().runContextByRunId;
  const value = contexts.get(runId)?.get(params.pluginId)?.get(namespace);
  return value === undefined ? undefined : structuredClone(value);
}

type PluginRunContextSelection = {
  pluginId?: string;
  runId?: string;
  namespace?: string;
};

/** Retained for the public test-runtime cleanup-scope option. */
export function preparePluginRunContextCleanup(): <T>(run: () => T) => T {
  return (run) => run();
}

export function clearPluginRunContext(params: PluginRunContextSelection): void {
  // Empty namespaces select all entries; set/get cannot address an empty key.
  const namespaceFilter = normalizePluginHostHookId(params.namespace) || undefined;
  const state = getPluginHostRuntimeState();
  const contexts = state.runContextByRunId;
  const runIds = params.runId ? [params.runId] : [...contexts.keys()];
  for (const runId of runIds) {
    const byPlugin = contexts.get(runId);
    if (!byPlugin) {
      continue;
    }
    const pluginIds = params.pluginId ? [params.pluginId] : [...byPlugin.keys()];
    for (const pluginId of pluginIds) {
      const namespaces = byPlugin.get(pluginId);
      if (!namespaces) {
        continue;
      }
      if (namespaceFilter !== undefined) {
        namespaces.delete(namespaceFilter);
      }
      if (namespaceFilter === undefined || namespaces.size === 0) {
        byPlugin.delete(pluginId);
      }
    }
    if (byPlugin.size === 0) {
      contexts.delete(runId);
    }
  }
  if (params.runId && !params.pluginId && namespaceFilter === undefined) {
    state.pendingAgentEventHandlersByRunId.delete(params.runId);
  }
}

function isTerminalAgentRunEvent(event: AgentEventPayload): boolean {
  const phase = event.data?.phase;
  return event.stream === "lifecycle" && (phase === "end" || phase === "error");
}

function logAgentEventSubscriptionFailure(
  pluginId: string,
  subscriptionId: string,
  error: unknown,
): void {
  log.warn(
    `plugin agent event subscription failed: plugin=${pluginId} subscription=${subscriptionId} error=${String(error)}`,
  );
}

function fitsAgentEventMetadataString(event: AgentEventPayload, key: string, value: string) {
  if (value.length <= 256) {
    return true;
  }
  // Keep the exact call ID accepted by the worker wire. All other metadata keeps its UTF-16 limit.
  return (
    event.stream === "exec_audit" &&
    key === "toolCallId" &&
    !Object.hasOwn(event.data, "pluginId") &&
    value.length <= 2 * WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH &&
    Array.from(value).length <= WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH
  );
}

function snapshotAgentEventMetadata(event: AgentEventPayload): AgentEventPayload {
  const data: Record<string, unknown> = {};
  for (const key of Object.keys(event.data)) {
    const descriptor = Object.getOwnPropertyDescriptor(event.data, key);
    if (!descriptor || !("value" in descriptor)) {
      continue;
    }
    const value: unknown = descriptor.value;
    if (
      value === null ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      (typeof value === "string" && fitsAgentEventMetadataString(event, key, value))
    ) {
      Object.defineProperty(data, key, { ...descriptor, configurable: true, writable: true });
    }
  }
  return { ...event, data, ...(event.preamble && { preamble: { ...event.preamble } }) };
}

export function dispatchPluginAgentEventSubscriptions({
  registry,
  event,
  isLive,
}: {
  registry: PluginRegistry | null | undefined;
  event: AgentEventPayload;
  isLive: () => boolean;
}): void {
  const subscriptions = registry?.agentEventSubscriptions ?? [];
  const { runId, stream } = event;
  const isTerminalEvent = isTerminalAgentRunEvent(event);
  for (const registration of subscriptions) {
    const streams = registration.subscription.streams;
    if ((stream === "exec_audit" || streams?.length) && !streams?.includes(stream)) {
      continue;
    }
    const phases = registration.subscription.phases;
    if (phases && phases.length > 0) {
      const data = event.data;
      if (
        !data ||
        typeof data !== "object" ||
        typeof data.phase !== "string" ||
        !phases.includes(data.phase)
      ) {
        continue;
      }
    }
    const pluginId = registration.pluginId;
    const subscriptionId = registration.subscription.id;
    let handlerActive = true;
    const ctx: PluginAgentEventSubscriptionContext = {
      getRunContext: ((namespace: string) =>
        isLive()
          ? getPluginRunContext({
              pluginId,
              get: { runId, namespace },
            })
          : undefined) as PluginAgentEventSubscriptionContext["getRunContext"],
      setRunContext: (namespace: string, value: PluginJsonValue) => {
        if (!isLive()) {
          return;
        }
        setPluginRunContext({
          pluginId,
          patch: { runId, namespace, value },
          allowClosedRun:
            isTerminalEvent &&
            handlerActive &&
            !getPluginHostRuntimeState().terminalEventCleanupExpiredRunIds.has(runId),
        });
      },
      clearRunContext: (namespace?: string) => {
        if (!isLive()) {
          return;
        }
        clearPluginRunContext({ pluginId, runId, namespace });
      },
    };
    try {
      const pending = Promise.resolve(
        registration.subscription.handle(
          registration.subscription.payload === "metadata"
            ? snapshotAgentEventMetadata(event)
            : structuredClone(event),
          ctx,
        ),
      )
        .catch((error: unknown) => {
          logAgentEventSubscriptionFailure(pluginId, subscriptionId, error);
        })
        .finally(() => {
          handlerActive = false;
        });
      trackAgentEventHandler(runId, pluginId, stream, pending);
    } catch (error) {
      handlerActive = false;
      logAgentEventSubscriptionFailure(pluginId, subscriptionId, error);
    }
  }
  if (isTerminalEvent) {
    rememberBoundedRunId(getPluginHostRuntimeState().closedRunIds, runId);
    void waitForTerminalEventHandlers(runId).then(() => {
      clearPluginRunContext({ runId });
    });
  }
}

export function registerPluginSessionSchedulerJob(params: {
  pluginId: string;
  pluginName?: string;
  job: PluginSessionSchedulerJobRegistration;
  ownerRegistry?: PluginRegistry;
}): PluginSessionSchedulerJobHandle | undefined {
  const id = normalizeOptionalString(params.job.id);
  const sessionKey = normalizeOptionalString(params.job.sessionKey);
  const kind = normalizeOptionalString(params.job.kind);
  if (!id || !sessionKey || !kind) {
    return undefined;
  }
  const state = getPluginHostRuntimeState();
  const jobs = state.schedulerJobsByPlugin.get(params.pluginId) ?? new Map();
  const generation = state.nextSchedulerJobGeneration++;
  jobs.set(id, {
    job: { ...params.job, id, sessionKey, kind },
    generation,
    ...(params.ownerRegistry ? { ownerRegistry: params.ownerRegistry } : {}),
  });
  state.schedulerJobsByPlugin.set(params.pluginId, jobs);
  return { id, pluginId: params.pluginId, sessionKey, kind };
}

/** Publish collected jobs and transfer dynamic jobs without rotating retained instances. */
export function publishPluginSessionSchedulerJobs(registry: PluginRegistry): void {
  const state = getPluginHostRuntimeState();
  for (const [pluginId, jobs] of state.schedulerJobsByPlugin) {
    const retained = registry.plugins.find((record) => record.id === pluginId);
    for (const job of jobs.values()) {
      if (retained && job.ownerRegistry?.plugins.includes(retained)) {
        job.ownerRegistry = registry;
      }
    }
  }
  for (const registration of registry.sessionSchedulerJobs) {
    // Retained declarations have already published, even if their live job changed or ended.
    if (registration.generation !== undefined) {
      continue;
    }
    registration.generation = state.nextSchedulerJobGeneration;
    registerPluginSessionSchedulerJob({ ...registration, ownerRegistry: registry });
  }
}

export function deletePluginSessionSchedulerJob(params: {
  pluginId: string;
  jobId: string;
  sessionKey?: string;
  expectedGeneration?: number;
}): void {
  const state = getPluginHostRuntimeState();
  const jobs = state.schedulerJobsByPlugin.get(params.pluginId);
  const record = jobs?.get(params.jobId);
  if (!jobs || !record) {
    return;
  }
  if (params.sessionKey && record.job.sessionKey !== params.sessionKey) {
    return;
  }
  if (params.expectedGeneration !== undefined && record.generation !== params.expectedGeneration) {
    return;
  }
  jobs.delete(params.jobId);
  if (jobs.size === 0) {
    state.schedulerJobsByPlugin.delete(params.pluginId);
  }
}

export function makePluginSessionSchedulerJobKey(pluginId: string, jobId: string): string {
  return JSON.stringify([pluginId, jobId]);
}

export async function cleanupPluginSessionSchedulerJobs(params: {
  pluginId?: string;
  reason: PluginHostCleanupReason;
  sessionKey?: string;
  records?: readonly {
    pluginId: string;
    pluginName?: string;
    job: PluginSessionSchedulerJobRegistration;
    generation?: number;
  }[];
  preserveJobIds?: ReadonlySet<string>;
  excludeJobKeys?: ReadonlySet<string>;
  shouldCleanup?: () => boolean;
  cleanupOwnerRegistry?: PluginRegistry;
  preserveOwnerRegistry?: PluginRegistry | null;
}): Promise<Array<{ pluginId: string; hookId: string; error: unknown }>> {
  const state = getPluginHostRuntimeState();
  const failures: Array<{ pluginId: string; hookId: string; error: unknown }> = [];
  const shouldCleanup = params.shouldCleanup ?? (() => true);
  if (!shouldCleanup()) {
    return failures;
  }
  const cleanupJob = async (
    pluginId: string,
    jobId: string,
    record: { job: PluginSessionSchedulerJobRegistration; generation?: number },
    registeredSessionKey?: string,
  ): Promise<void> => {
    const hookId = `scheduler:${jobId}`;
    try {
      await withPluginHostCleanupTimeout(hookId, () =>
        runPluginCleanup(record.job.cleanup ?? record.job, () =>
          record.job.cleanup?.({
            reason: params.reason,
            sessionKey: registeredSessionKey ?? record.job.sessionKey,
            jobId,
          }),
        ),
      );
    } catch (error) {
      failures.push({ pluginId, hookId, error });
      return;
    }
    if (shouldCleanup()) {
      // A replacement may now own this id; delete only the generation we cleaned.
      deletePluginSessionSchedulerJob({
        pluginId,
        jobId,
        sessionKey: registeredSessionKey,
        expectedGeneration: record.generation,
      });
    }
  };
  const registryRecordKeys = new Set<string>();
  const schedulerJobKey = (pluginId: string, jobId: string, sessionKey: string) =>
    `${pluginId}\0${jobId}\0${sessionKey}`;
  if (params.records) {
    for (const record of params.records) {
      if (!shouldCleanup()) {
        return failures;
      }
      if (params.pluginId && record.pluginId !== params.pluginId) {
        continue;
      }
      const jobId = normalizeOptionalString(record.job.id);
      const sessionKey = normalizeOptionalString(record.job.sessionKey);
      if (!jobId || !sessionKey) {
        continue;
      }
      if (params.sessionKey && sessionKey !== params.sessionKey) {
        continue;
      }
      const liveRecord = state.schedulerJobsByPlugin.get(record.pluginId)?.get(jobId);
      // Unpublished candidates have no generation and must never clean a live predecessor.
      if (
        record.generation === undefined ||
        !liveRecord ||
        liveRecord.job.sessionKey !== sessionKey
      ) {
        continue;
      }
      const preserveJob = params.preserveJobIds?.has(jobId) ?? false;
      if (preserveJob) {
        // preserveJobIds means "do not run cleanup at all" — even across
        // generation mismatches. The generation-matched deletion below would
        // otherwise still call the OLD cleanup callback, which can remove
        // external scheduled jobs (e.g. cron.remove) and break the live
        // newer-generation registration that took over this jobId.
        continue;
      }
      if (liveRecord.generation === record.generation) {
        registryRecordKeys.add(schedulerJobKey(record.pluginId, jobId, sessionKey));
      }
      // A newer generation may already own this id. The old cleanup callback can
      // still release plugin-owned resources, while deletion below is generation
      // matched so it cannot remove the newer live record.
      await cleanupJob(record.pluginId, jobId, record, sessionKey);
    }
  }
  const pluginIds = params.pluginId ? [params.pluginId] : [...state.schedulerJobsByPlugin.keys()];
  for (const pluginId of pluginIds) {
    if (!shouldCleanup()) {
      return failures;
    }
    const jobs = state.schedulerJobsByPlugin.get(pluginId);
    if (!jobs) {
      continue;
    }
    for (const [jobId, record] of jobs.entries()) {
      if (!shouldCleanup()) {
        return failures;
      }
      if (params.sessionKey && record.job.sessionKey !== params.sessionKey) {
        continue;
      }
      // Dynamic jobs share a process-global index. Registry retirement must only
      // clean its own records or it can delete jobs owned by another live surface.
      if (
        params.cleanupOwnerRegistry !== undefined &&
        record.ownerRegistry !== params.cleanupOwnerRegistry
      ) {
        continue;
      }
      if (registryRecordKeys.has(schedulerJobKey(pluginId, jobId, record.job.sessionKey))) {
        continue;
      }
      if (
        params.preserveOwnerRegistry !== undefined &&
        record.ownerRegistry === params.preserveOwnerRegistry
      ) {
        continue;
      }
      if (params.excludeJobKeys?.has(makePluginSessionSchedulerJobKey(pluginId, jobId))) {
        continue;
      }
      if (params.preserveJobIds?.has(jobId)) {
        continue;
      }
      await cleanupJob(pluginId, jobId, record);
    }
  }
  return failures;
}

export function clearPluginHostRuntimeState(): void {
  clearPluginRunContext({});
  const state = getPluginHostRuntimeState();
  state.schedulerJobsByPlugin.clear();
  state.pendingAgentEventHandlersByRunId.clear();
  state.agentEventBacklogsByPlugin.clear();
  state.closedRunIds.clear();
  state.terminalEventCleanupExpiredRunIds.clear();
}
