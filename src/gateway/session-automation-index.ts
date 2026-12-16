import { registerSessionMaintenancePreserveKeysProvider } from "../config/sessions/store-maintenance-preserve.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { resolveScheduledPrincipal } from "../cron/execution-context.js";
import { resolveCronJobSessionBindings } from "../cron/job-session-bindings.js";
import type { CronStoredJob } from "../cron/types.js";
import { getChildLogger } from "../logging/logger.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { sessionChanges } from "../sessions/session-row-changes.js";

type SessionAutomationSource = {
  getJobs: () => readonly CronStoredJob[] | undefined;
  getDefaultAgentId: () => string | undefined;
};

let source: SessionAutomationSource | null = null;
let awaitingSource = false;
let loadFailureReported = false;

let memo: {
  jobs: readonly CronStoredJob[] | undefined;
  defaultAgentId: string | undefined;
  cfg: OpenClawConfig;
  keys: ReadonlySet<string>;
} | null = null;
let publishedKeys: ReadonlySet<string> | undefined;

export function registerSessionAutomationSource(next: SessionAutomationSource | null): void {
  source = next;
  if (next) {
    awaitingSource = false;
  }
  invalidateSessionAutomationIndex();
}

export function expectSessionAutomationSource(): void {
  awaitingSource = true;
}

export function createSessionAutomationSource(
  cron: {
    getLoadedJobs: () => readonly CronStoredJob[] | undefined;
    getDefaultAgentId: () => string | undefined;
  },
  loadsJobs: boolean,
): SessionAutomationSource {
  awaitingSource = loadsJobs;
  return { getJobs: () => cron.getLoadedJobs(), getDefaultAgentId: () => cron.getDefaultAgentId() };
}

export function reportSessionAutomationSourceLoadFailed(error: unknown): boolean {
  if (source || !awaitingSource || loadFailureReported) {
    return false;
  }
  loadFailureReported = true;
  getChildLogger({ subsystem: "session-maintenance" }).warn(
    "automatic session archiving is paused: automations failed to load; archiving resumes after cron starts successfully",
    { error: String(error) },
  );
  return true;
}

export function unregisterSessionAutomationSource(owner: SessionAutomationSource): void {
  if (source !== owner) {
    return;
  }
  source = null;
  invalidateSessionAutomationIndex();
}

export function invalidateSessionAutomationIndex(): void {
  if (!memo) {
    return;
  }
  publishAutomationKeys(refreshAutomationKeys(memo.cfg).keys);
}

function publishAutomationKeys(current: ReadonlySet<string>) {
  const previous = publishedKeys ?? new Set<string>();
  publishedKeys = current;
  for (const identity of new Set([...previous, ...current])) {
    if (previous.has(identity) === current.has(identity)) {
      continue;
    }
    const separator = identity.indexOf("\0");
    sessionChanges.emit({
      scope: "automation",
      facts: { kind: "unchanged" },
      sessionKey: separator < 0 ? identity : identity.slice(separator + 1),
      ...(separator < 0 ? {} : { agentId: identity.slice(0, separator) }),
    });
  }
}

function buildAutomationKeys(
  jobs: readonly CronStoredJob[],
  cfg: OpenClawConfig,
  defaultAgentId: string | undefined,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const job of jobs) {
    if (!job.enabled) {
      continue;
    }
    for (const [key, agentId] of resolveCronJobSessionBindings(job, { cfg, defaultAgentId })) {
      if (parseAgentSessionKey(key)) {
        keys.add(key);
      } else {
        keys.add(`${agentId}\0${key}`);
      }
    }
  }
  return keys;
}

function refreshAutomationKeys(cfg: OpenClawConfig) {
  const jobs = source?.getJobs();
  const defaultAgentId = source?.getDefaultAgentId();
  memo = {
    jobs,
    cfg,
    defaultAgentId,
    keys: buildAutomationKeys(jobs ?? [], cfg, defaultAgentId),
  };
  publishedKeys ??= memo.keys;
  return memo;
}

function* enabledAutomationParentSessionKeys(): Generator<string> {
  const defaultAgentId = source?.getDefaultAgentId();
  for (const job of source?.getJobs() ?? []) {
    if (!job.enabled) {
      continue;
    }
    const agentId = tryResolveCronJobEffectiveAgentId(job, defaultAgentId);
    if (!agentId) {
      continue;
    }
    const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId });
    if (!("error" in principal) && principal.kind === "parent") {
      yield principal.parent.sessionKey;
    }
  }
}

registerSessionMaintenancePreserveKeysProvider(async () => ({
  capture: enabledAutomationParentSessionKeys,
  isPending: () => awaitingSource && !source,
  dispose() {},
}));

export function sessionHasAutomation(
  sessionKey: string,
  cfg: OpenClawConfig,
  agentId?: string,
): boolean {
  const jobs = source?.getJobs();
  const defaultAgentId = source?.getDefaultAgentId();
  const configChanged = memo && memo.cfg !== cfg;
  const current =
    memo && memo.jobs === jobs && memo.cfg === cfg && memo.defaultAgentId === defaultAgentId
      ? memo
      : refreshAutomationKeys(cfg);
  if (configChanged) {
    publishAutomationKeys(current.keys);
  }
  const identity = parseAgentSessionKey(sessionKey)
    ? sessionKey
    : agentId
      ? `${normalizeAgentId(agentId)}\0${sessionKey}`
      : undefined;
  return identity ? current.keys.has(identity) : false;
}
