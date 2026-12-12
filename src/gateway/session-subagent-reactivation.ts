import { readAcpSessionMetaForEntries } from "../acp/runtime/session-meta-readonly.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  restoreSubagentRunsFromDisk,
} from "../agents/subagents/registry/subagent-registry-persistence.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  getLatestSubagentRunByChildSessionKey,
} from "../agents/subagents/registry/subagent-registry-read.js";
import {
  isSameSubagentRun,
  isSameSubagentRunOwner,
} from "../agents/subagents/registry/subagent-run-generation.js";
import { isVisibleSpawnedSession } from "../agents/subagents/spawn/subagent-capabilities.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { GatewayContextResolver } from "./server-methods/types.js";

/** Bind an explicitly requested follow-up to its current child task owner. */
export async function reactivateCompletedSubagentSession(params: {
  sessionKey: string;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  runId?: string;
  task?: string;
  gatewayContextResolver?: GatewayContextResolver;
  assertCurrent?: () => void;
  session?: {
    cfg: OpenClawConfig;
    activeSessionAgentId: string;
    sessionEntry?: SessionEntry;
  };
  /** A wake continues the task paused on this chat; without a paused task it stays a follow-up. */
  continuesPausedTask?: true;
}): Promise<boolean> {
  const runId = params.runId?.trim();
  if (!runId) {
    return false;
  }
  const admittedEntry = params.session?.sessionEntry;
  const sessionEntry = admittedEntry
    ? { sessionId: admittedEntry.sessionId, lifecycleRevision: admittedEntry.lifecycleRevision }
    : undefined;
  const paused = getLatestLiveSubagentRunByChildSessionKey(
    params.sessionKey,
    (entry) => entry.pauseReason === "sessions_yield",
  );
  // A visible spawned session is a chat once its delegated task completed: a person's later
  // turn there is not owed to the requester and has no completion authority to report with.
  // A paused (yielded) task still owes its requester, so its follow-up keeps that wake.
  if (
    !paused &&
    admittedEntry &&
    isVisibleSpawnedSession(params.sessionKey, { entry: admittedEntry })
  ) {
    return false;
  }
  if (
    params.continuesPausedTask &&
    // A stopped task stays stopped; its late handoff result runs as an ordinary follow-up.
    (!paused || paused.killIntent || paused.killReconciliation)
  ) {
    return false;
  }
  const existing = paused ?? (await getLatestSubagentRunByChildSessionKey(params.sessionKey));
  if (!existing || typeof existing.execution.endedAt !== "number") {
    return false;
  }
  if (params.gatewayContextResolver && !params.gatewayContextResolver()) {
    return false;
  }
  if (params.session) {
    const [acpMeta] = await readAcpSessionMetaForEntries({
      cfg: params.session.cfg,
      entries: [
        {
          agentId: params.session.activeSessionAgentId,
          sessionKey: params.sessionKey,
          entry: params.session.sessionEntry,
        },
      ],
    });
    params.assertCurrent?.();
    if (acpMeta) {
      return false;
    }
  }
  const stateContext = captureOpenClawStateWorkerContext();
  const liveSource = () =>
    getLatestLiveSubagentRunByChildSessionKey(
      params.sessionKey,
      (entry) => entry.runId === existing.runId,
    );
  if (!liveSource()) {
    await restoreSubagentRunsFromDisk({
      runs: subagentRuns,
      mergeOnly: true,
      context: stateContext,
      assertCurrent: params.assertCurrent,
    });
  }
  const source = liveSource();
  if (!source || !isSameSubagentRun(source, existing)) {
    return false;
  }
  const latest = getLatestLiveSubagentRunByChildSessionKey(params.sessionKey);
  const assertOriginalOwnerCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = liveSource();
    const currentLatest = getLatestLiveSubagentRunByChildSessionKey(params.sessionKey);
    if (
      !isSameSubagentRunOwner(current, source) ||
      (latest ? !isSameSubagentRunOwner(currentLatest, latest) : currentLatest !== undefined) ||
      (current && typeof current.execution.endedAt !== "number")
    ) {
      throw new Error("subagent follow-up source changed while its writes settled");
    }
    params.assertCurrent?.();
    if (params.gatewayContextResolver && !params.gatewayContextResolver()) {
      throw new Error("subagent follow-up Gateway owner retired");
    }
  };
  const runtime = await import("../agents/subagents/registry/subagent-registry.js");
  assertOriginalOwnerCurrent();
  const task = params.task;
  const hasTask = typeof task === "string" && task.trim().length > 0;
  // A yielded child still owes its parent completion; operator follow-ups must
  // preserve that wake rather than treating the task as already completed.
  const gatewayBinding = params.gatewayContextResolver
    ? { gatewayContextResolver: params.gatewayContextResolver }
    : {};
  const replace = async () =>
    source.pauseReason === "sessions_yield"
      ? await runtime.adoptPausedSubagentRunForFollowUp({
          childSessionKey: params.sessionKey,
          sessionEntry,
          runId,
          task: hasTask ? task : source.task,
          assertCurrent: assertOriginalOwnerCurrent,
          ...gatewayBinding,
        })
      : await runtime.replaceSubagentRunAfterSteerCore({
          previousRunId: source.runId,
          nextRunId: runId,
          preserveCompletedRun: true,
          sessionEntry,
          runTimeoutSeconds: source.runTimeoutSeconds ?? 0,
          ...(hasTask ? { task } : {}),
          assertCurrent: assertOriginalOwnerCurrent,
          ...gatewayBinding,
        });
  const replaced = params.operatorAuthority
    ? await withGatewayToolCallerIdentity(
        {
          agentId:
            params.session?.activeSessionAgentId ??
            source.childAgentId ??
            resolveAgentIdFromSessionKey(params.sessionKey),
          sessionKey: params.sessionKey,
          operatorAuthority: params.operatorAuthority,
          gatewayContextResolver: params.gatewayContextResolver,
        },
        replace,
      )
    : await replace();
  if (replaced) {
    return true;
  }
  const currentOwner = getLatestLiveSubagentRunByChildSessionKey(params.sessionKey);
  if (currentOwner?.runId === runId) {
    return true;
  }
  throw new Error("subagent follow-up owner replacement was rejected");
}
