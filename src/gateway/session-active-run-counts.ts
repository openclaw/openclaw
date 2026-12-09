import { getSubagentRegistryPublicationRevision } from "../agents/subagents/registry/subagent-registry-publication.js";
import { listSubagentSessionKeysForRuns } from "../agents/subagents/registry/subagent-registry-read.js";
import type { GatewayWorkMetricsChange } from "../infra/gateway-work-metrics-events.js";
import { getRpcSourceForGateway } from "../sessions/session-controller.rpc-sources.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "./session-request-agent.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { createSessionRowSelection } from "./session-row-selection.js";
import type { SessionRuntimeScope } from "./session-runtime-scope.js";

type Counts = { running: number; queued: number };

/** Count visible physical winners once, then replace only the affected logical keys. */
export function createVisibleActiveSessionRunCounts(
  resolveGatewayContext: SessionRuntimeScope["resolveGatewayContext"],
) {
  const changedRows = new Set<string>();
  const runtimeKeys = new Set<string>();
  const changedRuns = new Set<string>();
  let sourcesDirty = false;
  let reset = true;
  let prepared:
    | {
        projection: SessionRowProjection;
        cfg: SessionRowProjection["state"]["cfg"];
        scope: ReturnType<SessionRowProjection["state"]["scope"]>;
        agentRuns: SessionRowProjection["state"]["rowContext"]["projectedAgentRuns"];
        subagents: number;
        project: ReturnType<typeof createVisibleActiveSessionRunProjector>;
        identities: ReadonlySet<string>;
      }
    | undefined;
  const byKey = new Map<string, Counts>();
  const totals: Counts = { running: 0, queued: 0 };
  const clearChanges = () => {
    changedRows.clear();
    runtimeKeys.clear();
    changedRuns.clear();
    sourcesDirty = reset = false;
  };
  const clearCounts = () => {
    byKey.clear();
    totals.running = totals.queued = 0;
  };

  return {
    sessionChanged(this: void, change: SessionRowChange) {
      if ("sessionKey" in change) {
        (change.scope === "runtime" &&
        !change.runtimeRunId &&
        !change.factsInvalidated &&
        (!change.facts || change.facts.kind === "unchanged")
          ? runtimeKeys
          : changedRows
        ).add(change.sessionKey);
      } else if (!change.runtimeRunId) {
        reset = true;
      }
      if (change.runtimeSession) {
        changedRows.add(change.runtimeSession.sessionId);
      }
      if (change.runtimeRunId) {
        changedRuns.add(change.runtimeRunId);
      }
    },
    workChanged(change: GatewayWorkMetricsChange) {
      sourcesDirty = true;
      if (!change) {
        reset = true;
      } else if ("runId" in change) {
        changedRuns.add(change.runId);
      } else {
        for (const identity of change) {
          changedRows.add(identity);
        }
      }
    },
    clear() {
      prepared = undefined;
      clearChanges();
      clearCounts();
      reset = true;
    },
    read(projection: SessionRowProjection): Counts {
      const { cfg, scope, rowContext } = projection.state;
      const roster = scope({});
      const agentRuns = rowContext.projectedAgentRuns;
      const subagents = getSubagentRegistryPublicationRevision();
      const subagentsChanged = prepared?.subagents !== subagents;
      const rebuild =
        reset ||
        prepared?.projection !== projection ||
        prepared.cfg !== cfg ||
        prepared.scope !== roster ||
        (prepared.agentRuns !== agentRuns && changedRuns.size === 0) ||
        (subagentsChanged && runtimeKeys.size === 0 && changedRuns.size === 0);
      if (subagentsChanged) {
        for (const key of runtimeKeys) {
          changedRows.add(key);
        }
      }
      const previous = prepared;
      if (rebuild || sourcesDirty || changedRuns.size > 0 || subagentsChanged) {
        const project = createVisibleActiveSessionRunProjector(
          agentRuns,
          undefined,
          resolveGatewayContext,
          projection.physicalPaths,
        );
        prepared = {
          projection,
          cfg,
          scope: roster,
          agentRuns,
          subagents,
          project,
          identities: project.candidateSessionIdsOrKeys(),
        };
      }
      const { project, identities } = prepared!;
      if (rebuild) {
        clearCounts();
      } else if (previous !== prepared) {
        // The run index also carries visibility through session ID aliases.
        for (const identity of previous!.identities) {
          if (!identities.has(identity)) {
            changedRows.add(identity);
          }
        }
        for (const identity of identities) {
          if (!previous!.identities.has(identity)) {
            changedRows.add(identity);
          }
        }
        // A run can supply liveness or capacity to a different controller or child key.
        for (const runId of changedRuns) {
          const source = getRpcSourceForGateway(runId, resolveGatewayContext);
          for (const alias of source?.input.mailbox.owner.aliases ?? []) {
            changedRows.add(alias);
          }
        }
        if (changedRuns.size > 0) {
          for (const key of listSubagentSessionKeysForRuns(changedRuns)) {
            changedRows.add(key);
          }
        }
      }
      const query = rebuild ? identities : changedRows;
      if (query.size === 0) {
        clearChanges();
        return { ...totals };
      }
      const candidates = projection.selectEntries(
        { candidateSessionIdsOrKeys: query, sortBy: null },
        true,
      );
      // An ID match selects the whole logical key. Federation and archive filtering
      // must see all its physical competitors before we consult live activity.
      const activeKeys = new Set<string>();
      for (const row of candidates) {
        if (!rebuild) {
          changedRows.add(row.key);
        }
        if (identities.has(row.key) || identities.has(row.entry.sessionId)) {
          activeKeys.add(row.key);
        }
      }
      const selection = createSessionRowSelection(cfg, roster, true, () => rowContext);
      for (const row of candidates) {
        if (activeKeys.has(row.key)) {
          selection.add(row);
        }
      }
      const selected = selection.read(undefined, candidates);
      for (const key of changedRows) {
        const counts = byKey.get(key);
        if (counts) {
          totals.running -= counts.running;
          totals.queued -= counts.queued;
          byKey.delete(key);
        }
      }
      for (const [key] of selected.entries(false)) {
        const row = selected.get(key)!;
        if (row.selection.isCronRun || row.selection.isPhantom) {
          continue;
        }
        const active = project({
          storePath: row.storeTarget.storePath,
          requestedKey: row.key,
          canonicalKey: row.key,
          sessionId: row.entry.sessionId,
          agentId: row.agentId,
          defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, row.key),
        });
        if (active.active) {
          const status = active.status === "queued" ? "queued" : "running";
          const counts = byKey.get(row.key) ?? { running: 0, queued: 0 };
          counts[status]++;
          totals[status]++;
          byKey.set(row.key, counts);
        }
      }
      clearChanges();
      return { ...totals };
    },
  };
}
