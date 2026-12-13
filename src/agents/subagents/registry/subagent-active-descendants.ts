import { readAgentRunIndexVersion } from "../../../infra/agent-run-registry-state.js";
import { readSwarmReservationRevision } from "../swarm/swarm-scheduler.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import { isSameSubagentRun } from "./subagent-run-generation.js";
import { getSubagentRunStaleAt, hasSubagentRunEnded } from "./subagent-run-liveness.js";

/** Latest children own ancestor contributions; readers consume the maintained facts. */
export function buildSubagentActiveDescendants<T extends SubagentRunReadRecord>(
  latestRunsByChildSessionKey: ReadonlyMap<string, T>,
  inMemoryDisplayByChildSessionKey: ReadonlyMap<string, T>,
  isRetainedReadRun: (entry: T, clock: number) => boolean,
  now: number,
) {
  const contributions = new Map<string, { roots: Set<string>; active: number }>();
  const activeByRoot = new Map<
    string,
    { count: number; dynamic: Map<string, number>; nextChange: number }
  >();
  const activeRequesters = new Set<string>();
  const activeChildDeadlines = new Map<string, number>();
  const dirtyBoundaries = new Set<string>();
  let initialized = false;
  let activeClock = now;
  let nextChange = Infinity;
  let liveRevision = -1;
  let reservationRevision = -1;
  const staleBoundary = (entry: T, clock: number): number => {
    const staleAt = getSubagentRunStaleAt(entry);
    return staleAt >= clock ? staleAt : Infinity;
  };
  function updateRoot(root: string, child: string, delta: number, boundary?: number) {
    let state = activeByRoot.get(root);
    if (!state) {
      activeByRoot.set(root, (state = { count: 0, dynamic: new Map(), nextChange: Infinity }));
    }
    state.count += delta;
    const previous = state.dynamic.get(child);
    if (boundary === undefined) {
      state.dynamic.delete(child);
    } else {
      state.dynamic.set(child, boundary);
      state.nextChange = Math.min(state.nextChange, boundary);
    }
    if (!state.dynamic.size) {
      activeByRoot.delete(root);
      dirtyBoundaries.delete(root);
    } else if (previous === state.nextChange && (boundary ?? Infinity) > previous) {
      dirtyBoundaries.add(root);
    }
    if (state.count) {
      activeRequesters.add(root);
    } else {
      activeRequesters.delete(root);
    }
  }
  function repairChild(child: string, clock: number, refreshRoots = false) {
    const previous = contributions.get(child);
    const entry = latestRunsByChildSessionKey.get(child);
    if (!entry || hasSubagentRunEnded(entry)) {
      if (previous) {
        for (const root of previous.roots) {
          updateRoot(root, child, -previous.active);
        }
        contributions.delete(child);
        activeChildDeadlines.delete(child);
      }
      return;
    }
    const roots = refreshRoots || !previous ? new Set<string>() : previous.roots;
    if (roots !== previous?.roots) {
      // Follow latest requester links through ended ancestors and count cycles once.
      let root = entry.requesterSessionKey;
      while (root && root !== child && !roots.has(root)) {
        roots.add(root);
        root = latestRunsByChildSessionKey.get(root)?.requesterSessionKey ?? "";
      }
      if (previous) {
        for (const oldRoot of previous.roots) {
          if (!roots.has(oldRoot)) {
            updateRoot(oldRoot, child, -previous.active);
          }
        }
      }
    }
    const active = Number(isRetainedReadRun(entry, clock));
    let boundary = staleBoundary(entry, clock);
    const current = inMemoryDisplayByChildSessionKey.get(child);
    if (current && isSameSubagentRun(current, entry)) {
      boundary = Math.min(boundary, staleBoundary(current, clock));
    }
    for (const root of roots) {
      updateRoot(root, child, active - (previous?.roots.has(root) ? previous.active : 0), boundary);
    }
    if (active) {
      activeChildDeadlines.set(child, boundary);
    } else {
      activeChildDeadlines.delete(child);
    }
    if (previous) {
      previous.active = active;
      previous.roots = roots;
    } else {
      contributions.set(child, { roots, active });
    }
    nextChange = Math.min(nextChange, boundary);
  }
  function prepareActive(clock: number) {
    nextChange = Infinity;
    if (initialized) {
      for (const child of contributions.keys()) {
        repairChild(child, clock);
      }
    } else {
      for (const [child] of latestRunsByChildSessionKey) {
        repairChild(child, clock);
      }
      initialized = true;
    }
  }

  return {
    activeByRoot,
    activeRequesters,
    activeChildDeadlines,
    prepare(clock: number) {
      const live = readAgentRunIndexVersion();
      const reservations = readSwarmReservationRevision();
      if (
        !initialized ||
        clock < activeClock ||
        clock > nextChange ||
        live !== liveRevision ||
        reservations !== reservationRevision
      ) {
        prepareActive(clock);
        activeClock = clock;
        liveRevision = live;
        reservationRevision = reservations;
      }
      if (dirtyBoundaries.size) {
        for (const root of dirtyBoundaries) {
          const state = activeByRoot.get(root)!;
          state.nextChange = Infinity;
          for (const pending of state.dynamic.values()) {
            state.nextChange = Math.min(state.nextChange, pending);
          }
        }
        dirtyBoundaries.clear();
      }
    },
    patch(affected: Iterable<string>, membershipChanged: boolean) {
      if (!initialized) {
        return;
      }
      let children = affected;
      if (membershipChanged) {
        // The old contribution index also covers descendants of a missing parent.
        const changed = new Set<string>();
        for (const child of affected) {
          changed.add(child);
          for (const descendant of activeByRoot.get(child)?.dynamic.keys() ?? []) {
            changed.add(descendant);
          }
        }
        children = changed;
      }
      for (const child of children) {
        repairChild(child, activeClock, membershipChanged);
      }
    },
  };
}
