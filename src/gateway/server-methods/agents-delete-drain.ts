import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  listAgentSessionMcpRuntimeIds,
  retireSessionMcpRuntimeForAgentDeletion,
} from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { tryResolveAgentOperationAgentId } from "../../agents/agent-scope-config.js";
import { drainAgentExecProcesses } from "../../agents/bash-process-control.js";
import { nativeAttemptAttachments } from "../../agents/embedded-agent-runner/run-state.js";
import {
  captureEmbeddedRunDrainTarget,
  type EmbeddedRunDrainTarget,
} from "../../agents/embedded-agent-runner/runs.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../../browser-lifecycle-cleanup.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntrySummariesInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey, toAgentStoreSessionKey } from "../../routing/session-key.js";
import {
  collectActiveAgentSessionWorkAdmissions,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
  startAgentWorkAdmissionInterruption,
} from "../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceIdentity,
  listRpcSourceEntries,
} from "../../sessions/session-controller.rpc-sources.js";
import { activeSessionOperations } from "../../sessions/session-controller.state.js";
import { settlesWithin } from "../../shared/settle-within.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { chatRunBelongsToAgent } from "../chat-run-owner.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import {
  prepareSessionLifecycleDrain,
  type SessionLifecycleDrain,
} from "./sessions-lifecycle-drain.js";
import type { GatewayRequestContext } from "./types.js";

/** The deletion journal already owns ingress; session owners retain cancellation writes. */
export async function drainAgentDeletionRuns(
  agentId: string,
  cfg: OpenClawConfig,
  context: GatewayRequestContext,
  assertDeletionCurrent: () => void,
): Promise<void> {
  let finished = false;
  const assertCurrent = () => {
    assertDeletionCurrent();
    if (finished) {
      throw new Error(`Agent ${agentId} deletion drain has ended`);
    }
  };
  assertCurrent();
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const defaultAgentId = tryResolveAgentOperationAgentId(cfg);
  const admissions = collectActiveAgentSessionWorkAdmissions({ agentId });
  const sessionlessRuns: EmbeddedRunDrainTarget[] = [];
  const mcpSessionIds = new Set<string>();
  const targets = new Map<string, Parameters<typeof prepareSessionLifecycleDrain>[0]>();
  const add = (
    sessionKey: string,
    sessionId?: string,
    scope = storePath,
    entry?: InternalSessionEntry,
  ) => {
    const canonicalKey = resolveSessionStoreIdentity({ cfg, sessionKey, agentId }).canonicalKey;
    const keys = [...new Set([sessionKey, canonicalKey])];
    const scoped = [...admissions].find(
      ([admissionScope, identities]) =>
        !admissionScope.startsWith("agent:") &&
        (keys.some((key) => identities.has(key)) ||
          Boolean(sessionId && identities.has(sessionId))),
    );
    const selectedScope = scoped?.[0] ?? scope;
    const key = JSON.stringify(
      sessionId ? ["session", sessionId] : ["key", selectedScope, canonicalKey],
    );
    const existing = targets.get(key);
    const sessionKeys = [...new Set([...keys, ...(existing?.sessionKeys ?? [])])];
    targets.set(key, {
      action: "delete",
      authorize: assertCurrent,
      context,
      storePath: selectedScope,
      agentId,
      defaultAgentId,
      sessionKey: canonicalKey,
      sessionKeys,
      sessionId,
      session: entry
        ? {
            ok: true,
            value: {
              cfg,
              storePath: selectedScope,
              entry,
              canonicalKey,
              agentId,
            },
          }
        : existing?.session,
      lifecycleIdentities: sessionId ? [...sessionKeys, sessionId] : sessionKeys,
    });
  };
  const addOwned = (
    run: { agentId?: string; sessionKey?: string; sessionId?: string } | undefined,
  ) => {
    if (run?.sessionKey && chatRunBelongsToAgent({ ...run, defaultAgentId }, agentId)) {
      add(run.sessionKey, run.sessionId);
    }
  };
  const drains: SessionLifecycleDrain[] = [];
  try {
    // Capture runtime owners before any asynchronous inventory or cancellation can settle them.
    for (const attachment of nativeAttemptAttachments()) {
      if (attachment.operation || attachment.sessionKey) {
        continue;
      }
      const run = captureEmbeddedRunDrainTarget(attachment, { agentId, defaultAgentId });
      if (run) {
        sessionlessRuns.push(run);
        mcpSessionIds.add(run.sessionId);
      }
    }
    for (const operation of activeSessionOperations()) {
      addOwned({
        agentId: operation.agentId,
        sessionKey: operation.key,
        sessionId: operation.sessionId,
      });
    }
    for (const [, source] of listRpcSourceEntries()) {
      addOwned(getRpcSourceIdentity(source));
    }
    for (const [scope, identities] of admissions) {
      for (const identity of identities) {
        if (parseAgentSessionKey(identity)?.agentId === agentId) {
          add(identity, undefined, scope.startsWith("agent:") ? storePath : scope);
        }
      }
    }
    for (const { sessionKey, entry } of await readSessionEntrySummariesInWorker({
      agentId,
      storePath,
      fields: ["lifecycleRevision"],
    })) {
      const owner = resolvePersistedSessionStoreOwnerForKey(cfg, sessionKey);
      if (
        (parseAgentSessionKey(sessionKey)?.agentId ??
          (owner.kind === "none" ? agentId : owner.agentId)) === agentId
      ) {
        add(sessionKey, entry.sessionId, storePath, entry);
      }
    }
    // Inventory resolves key-only admissions into their physical session drains.
    const physical = [...targets.values()].filter((target) => target.sessionId);
    for (const [key, target] of targets) {
      if (target.sessionId) {
        continue;
      }
      const owners = physical.filter((owner) =>
        owner.sessionKeys.some((alias) => target.sessionKeys.includes(alias)),
      );
      for (const owner of owners) {
        owner.sessionKeys = [...new Set([...owner.sessionKeys, ...target.sessionKeys])];
        owner.lifecycleIdentities = [
          ...new Set([...owner.lifecycleIdentities, ...target.lifecycleIdentities]),
        ];
      }
      if (owners.length) {
        targets.delete(key);
      }
    }
    assertCurrent();
    const sessionless = sessionlessRuns.map(async (run) => {
      assertCurrent();
      run.abort();
      if (!(await run.waitForEnd(SESSION_CONTROLLER_DRAIN_TIMEOUT_MS))) {
        throw new Error(
          `Embedded run in session ${run.sessionId} did not end. Wait for the run to end, then retry agents.delete; agent storage has been preserved.`,
        );
      }
    });
    const preparing = new Set(targets.values());
    const failures: unknown[] = [];
    const sessions = runTasksWithConcurrency({
      // Idle stored sessions still check durable placement; do not flood the shared worker pool.
      limit: 4,
      onTaskError: (error) => failures.push(error),
      tasks: [...preparing].map((target) => async () => {
        assertCurrent();
        const drain = await prepareSessionLifecycleDrain({
          ...target,
          onPrepared: () => preparing.delete(target),
        });
        if (finished) {
          drain.release();
          return;
        }
        drains.push(drain);
        if (drain.hasAuthoritativeWork()) {
          throw new Error(`Agent ${agentId} still has active work in ${target.sessionKey}`);
        }
      }),
    });
    const admitted = Promise.resolve().then(() => {
      assertCurrent();
      return startAgentWorkAdmissionInterruption({
        agentId,
        assertCurrent,
        reason: createAgentRunDirectAbortError("agent-delete"),
      }).released;
    });
    const terminals = Promise.resolve().then(async () => {
      const drain = context.terminalSessions?.beginAgentSessionDrain(agentId, assertCurrent);
      try {
        await drain?.drained;
      } finally {
        drain?.release();
      }
    });
    const settled = await settlesWithin(
      Promise.all(
        [sessions, admitted, ...sessionless, terminals].map((work) =>
          work.catch((error: unknown) => {
            failures.push(error);
          }),
        ),
      ),
      SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
    );
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `Agent ${agentId} deletion failed: ${[...new Set(failures.map((error) => formatErrorMessage(error)))].join("; ")}`,
      );
    }
    if (!settled) {
      if (preparing.size) {
        throw new Error(
          `Agent ${agentId} deletion preparation timed out for sessions: ${[...preparing].map((target) => target.sessionKey).join(", ")}. Check session placement availability, then retry agents.delete; agent storage has been preserved.`,
        );
      }
      throw new Error(
        `Agent ${agentId} deletion is still draining active work for sessions: ${[
          ...targets.values(),
        ]
          .map((target) => target.sessionId ?? target.sessionKey)
          .concat(sessionlessRuns.filter((run) => run.isActive()).map((run) => run.sessionId))
          .join(
            ", ",
          )}. Wait for active work to end, then retry agents.delete; agent storage has been preserved.`,
      );
    }
    await drainAgentExecProcesses(agentId, assertCurrent);
    for (const sessionId of listAgentSessionMcpRuntimeIds(agentId)) {
      mcpSessionIds.add(sessionId);
    }
    for (const target of targets.values()) {
      if (target.sessionId) {
        mcpSessionIds.add(target.sessionId);
      }
    }
    for (const sessionId of mcpSessionIds) {
      await retireSessionMcpRuntimeForAgentDeletion({ sessionId, agentId, assertCurrent });
    }
    await cleanupBrowserSessionsForLifecycleEnd({
      cfg,
      sessionKeys: [...targets.values()]
        .flatMap((target) => target.sessionKeys)
        .map((requestKey) => toAgentStoreSessionKey({ agentId, requestKey })),
      isCurrent: () => {
        assertCurrent();
        return true;
      },
      onWarn: (message) => context.logGateway.warn(message),
    });
    assertCurrent();
  } finally {
    finished = true;
    for (const run of sessionlessRuns) {
      run.release();
    }
    for (const drain of drains) {
      drain.release();
    }
  }
}
