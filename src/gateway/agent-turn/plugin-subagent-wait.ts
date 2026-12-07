import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentWaitParams } from "../../../packages/gateway-protocol/src/index.js";
import {
  matchesSubagentChildSessionIdentity,
  resolveSubagentChildAuthority,
} from "../../agents/subagents/registry/subagent-child-owner-match.js";
import {
  getSubagentRunsForPluginLaunch,
  subagentRuns,
} from "../../agents/subagents/registry/subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "../../agents/subagents/registry/subagent-registry-publication.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
} from "../../agents/subagents/registry/subagent-run-generation.js";
import {
  hasSubagentRunEnded,
  isYieldedSubagentRun,
} from "../../agents/subagents/registry/subagent-run-liveness.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createAgentWaitSessionAccess } from "../server-methods/agent.js";
import type { GatewayClient, GatewayRequestContext } from "../server-methods/types.js";
import { sameAgentJobSession } from "./agent-job.js";
import { prepareExactAgentTurnWait } from "./agent-wait.js";
import type { AgentJobSession } from "./types.js";

/** Recover only the registered execution in the plugin's original child session. */
export async function waitForPluginSubagent(
  context: GatewayRequestContext,
  client: GatewayClient,
  params: AgentWaitParams,
  pluginId: string,
) {
  const { runId } = params;
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const access = createAgentWaitSessionAccess(context, client);
  const readSession = (session: AgentJobSession, lifecycleRevision?: string) =>
    access.readsRunSession(session, undefined, { pluginId, lifecycleRevision });
  const prepared = prepareExactAgentTurnWait(context, params);
  const unavailable = { session: undefined, result: { runId, status: "timeout" as const } };
  const launches = () => getSubagentRunsForPluginLaunch(pluginId, runId);
  const initial = launches();
  if (!initial.length && !subagentRuns.get(runId.trim())?.execution.pluginLaunch) {
    // Preexisting rows have only a normalized ID; retain the ordinary unambiguous wait.
    const observed = await prepared.wait(readSession);
    return observed.session &&
      !observed.session.subagentRunOwner &&
      (await readSession(observed.session))
      ? observed
      : unavailable;
  }
  const registered = initial.length === 1 ? initial[0] : undefined;
  const generation = registered?.execution.pluginLaunch?.generation;
  if (!registered || generation === undefined) {
    return prepared.wait(undefined, { acceptsLiveSession: () => false });
  }
  const child = resolveSubagentChildAuthority(registered);
  if (child.status !== "verified") {
    return prepared.wait(undefined, { acceptsLiveSession: () => false });
  }
  const current = () => {
    const rows = launches();
    const row = rows.length === 1 ? rows[0] : undefined;
    return row?.execution.pluginLaunch?.generation === generation &&
      row.childSessionKey === registered.childSessionKey &&
      row.childAgentId === registered.childAgentId &&
      matchesSubagentChildSessionIdentity(registered, row.childSessionIdentity ?? null) &&
      (row.runId !== registered.runId || isSameSubagentRunOwner(row, registered))
      ? row
      : undefined;
  };
  const session = {
    lifecycleGeneration,
    agentId: child.childAgentId,
    sessionKey: registered.childSessionKey,
    sessionId: child.sessionIdentity.sessionId,
  };
  let sessionRead: Promise<boolean> | undefined;
  const canReadCurrent = async (entry: typeof registered) =>
    (await (sessionRead ??= readSession(session, child.sessionIdentity.lifecycleRevision))) &&
    isSameSubagentRunOwner(current(), entry);
  const acceptsLiveSession = (candidate: AgentJobSession | undefined) => {
    const entry = current();
    return Boolean(
      entry &&
      entry.runId === runId.trim() &&
      sameAgentJobSession(candidate, {
        ...session,
        subagentRunOwner: getSubagentRunRuntimeKey(entry),
      }),
    );
  };
  const observation = await prepared.wait(readSession, {
    acceptsLiveSession,
    async readRestoredCompletion() {
      const entry = current();
      const outcome = entry?.execution.outcome;
      if (
        !entry ||
        entry.execution.status !== "terminal" ||
        !hasSubagentRunEnded(entry) ||
        isYieldedSubagentRun(entry) ||
        !outcome ||
        outcome.status === "unknown"
      ) {
        return undefined;
      }
      const { status, error } = outcome;
      if (!(await canReadCurrent(entry))) {
        return undefined;
      }
      return {
        session,
        status,
        error,
        startedAt: entry.execution.startedAt,
        endedAt: entry.execution.endedAt,
      };
    },
    subscribeRestoredCompletion(wake) {
      const notify = AsyncLocalStorage.bind(wake);
      return subscribeSubagentRunChanges("persistence", ({ sessionKeys }) => {
        if (!sessionKeys || sessionKeys.includes(registered.childSessionKey)) {
          queueMicrotask(notify);
        }
      });
    },
  });
  const live = observation.session;
  if (
    live?.subagentRunOwner &&
    (!(await readSession(live, child.sessionIdentity.lifecycleRevision)) ||
      !acceptsLiveSession(live))
  ) {
    return unavailable;
  }
  return observation;
}
