import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveScheduledPrincipal } from "../execution-context.js";
import { resolveCronJobSessionBindings } from "../job-session-bindings.js";
import { loadCronJobsStoreWithConfigJobsReadOnlyByKey } from "../store/read-only.js";
import type { CronStoredJob } from "../types.js";
import { locked } from "./locked.js";
import type { CronServiceState } from "./state.js";
import { captureCronJobMutationSource } from "./store.js";

type Target = { sessionKey: string; agentId: string };
type Selection = { cfg: OpenClawConfig; defaultAgentId?: string };
const reservations = new Map<string, Set<{ selection: Selection; targets: Set<string> }>>();
const identity = (agentId: string, key: string) => agentId + "\0" + key;

function* dependencies(job: CronStoredJob, selection: Selection): Generator<Target> {
  const agentId = tryResolveCronJobEffectiveAgentId(job, selection.defaultAgentId);
  if (!agentId) {
    throw new Error("Automation routing is unavailable");
  }
  const bindings = resolveCronJobSessionBindings(job, selection);
  // Every valid definition has a run destination. Listing tolerates malformed rows;
  // a guarded archive must not interpret that fallback as proof of absence.
  if (!bindings.size) {
    throw new Error("Automation routing is unavailable");
  }
  for (const [sessionKey, owningAgentId] of bindings) {
    yield { agentId: owningAgentId, sessionKey };
  }
  const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId });
  if ("error" in principal) {
    throw new Error("Automation parent is unavailable");
  }
  if (principal.kind === "parent") {
    yield principal.parent;
  }
}

/** Only the selected conversations are reserved. Unrelated cron operations keep running. */
export async function reserveUnlinkedArchives(
  state: CronServiceState,
  cfg: OpenClawConfig,
  targets: readonly Target[],
) {
  return locked(state, async () => {
    const source = captureCronJobMutationSource(state);
    const snapshot = await loadCronJobsStoreWithConfigJobsReadOnlyByKey(
      source.storeKey,
      state.deps.env,
      { required: true },
    );
    source.assertCurrent();
    if (snapshot.invalidConfigRows.length) {
      throw new Error("Automation definitions could not be checked");
    }
    const selection = { cfg, defaultAgentId: source.defaultAgentId };
    const free = new Set(targets.map(({ agentId, sessionKey }) => identity(agentId, sessionKey)));
    for (const job of snapshot.store.jobs) {
      for (const target of dependencies(job, selection)) {
        free.delete(identity(target.agentId, target.sessionKey));
      }
    }
    const held = reservations.get(source.storeKey) ?? new Set();
    const reservation = { selection, targets: free };
    held.add(reservation);
    reservations.set(source.storeKey, held);
    return {
      isFree: ({ agentId, sessionKey }: Target) => free.has(identity(agentId, sessionKey)),
      assertCurrent: source.assertCurrent,
      release() {
        held.delete(reservation);
        if (!held.size) {
          reservations.delete(source.storeKey);
        }
      },
    };
  });
}

/** Check new physical links while holding the definition writer, before cancellation or persistence. */
export async function assertCronArchiveBindingsAvailable(
  state: CronServiceState,
  source: ReturnType<typeof captureCronJobMutationSource>,
  nextJob: CronStoredJob,
  previousJob?: CronStoredJob,
) {
  if (
    previousJob &&
    previousJob.agentId === nextJob.agentId &&
    previousJob.sessionKey === nextJob.sessionKey &&
    previousJob.sessionTarget === nextJob.sessionTarget &&
    previousJob.sourceConversation?.sessionKey === nextJob.sourceConversation?.sessionKey &&
    isDeepStrictEqual(previousJob.operatorSource?.source, nextJob.operatorSource?.source)
  ) {
    // Pausing or repairing unrelated fields never adds a link, even for a legacy definition.
    return;
  }
  const cfg = getRuntimeConfigSnapshot();
  const selection = { cfg: cfg ?? {}, defaultAgentId: source.defaultAgentId };
  const existing = new Set<string>();
  if (previousJob) {
    try {
      for (const target of dependencies(previousJob, selection)) {
        existing.add(identity(target.agentId, target.sessionKey));
      }
    } catch {
      // A repair must still be possible: check all links in the replacement as new.
      existing.clear();
    }
  }
  const added = new Map<string, Target>();
  for (const target of dependencies(nextJob, selection)) {
    const key = identity(target.agentId, target.sessionKey);
    if (!existing.has(key)) {
      added.set(key, target);
    }
  }
  for (const reservation of reservations.get(source.storeKey) ?? []) {
    for (const target of dependencies(nextJob, reservation.selection)) {
      if (reservation.targets.has(identity(target.agentId, target.sessionKey))) {
        throw new TypeError(
          "This conversation is being archived. Retry after the archive finishes.",
        );
      }
    }
  }
  // A reservation may already have finished by the time this writer starts. The lock
  // prevents a new guarded archive from selecting this job until its definition commits.
  for (const { agentId, sessionKey } of added.values()) {
    const storePath = cfg
      ? resolveSessionStorePathCore(cfg.session?.store, { agentId, env: state.deps.env })
      : (state.deps.resolveSessionStorePath?.(agentId) ??
        state.deps.sessionStorePath ??
        resolveSessionStorePathCore(undefined, { agentId, env: state.deps.env }));
    const entry = await readSessionEntryReadOnlyInWorker(
      {
        agentId,
        sessionKey,
        storePath,
        env: state.deps.env,
        projection: "list",
        readConsistency: "latest",
      },
      source.assertCurrent,
    );
    if (entry?.archivedAt !== undefined) {
      throw new TypeError(
        "Cannot attach an automation to an archived conversation. Restore it first.",
      );
    }
  }
}
