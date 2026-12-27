import { isDeepStrictEqual } from "node:util";
import { readSwarmReservationRevision } from "../agents/subagents/swarm/swarm-scheduler.js";
import { readAgentRunIndexVersion } from "../infra/agent-run-registry.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { MAX_SESSION_ROW_AUDIENCES } from "../shared/session-list-limits.js";
import { createSessionRowChildVisibility } from "./session-row-child-visibility.js";
import {
  identity,
  present,
  type MaterializedRow,
  type Row,
  type Query,
  type SnapshotOptions,
} from "./session-row-projection-record.js";
import type { SessionChildActivity, SessionListRowContext } from "./session-utils-contracts.js";
import {
  shouldPropagateChildActivity,
  sessionChildLinkExpiresAt,
  type SessionChildLink,
} from "./session-utils-core.js";
import {
  projectPreparedSessionChild,
  projectSessionChildContribution,
} from "./session-utils-display.js";
import {
  projectSessionRowChildLinks,
  type ProjectedSessionRowChildLinks,
} from "./session-utils-projection.js";

type Link = NonNullable<MaterializedRow["materialized"]["source"]["childLinks"]>[number];
type ChildIdentity = Pick<Link, "key" | "agentId" | "storePath">;
type CanReadChild = Parameters<ReturnType<typeof createSessionRowChildVisibility>["read"]>[2];
type PlacementChildren = (key: string) => readonly SessionChildLink[] | undefined;
type RunningChild = (link: Link, parentKey: string) => boolean;
type LinkedWork = {
  canRead?: CanReadChild;
  runningChild?: RunningChild;
  executionOnly?: false | ((link: Link, id: string) => boolean);
  placement?: PlacementChildren;
};
type ActivePath = { id: string; next?: ActivePath };
type Descendants = { active: boolean; expires: number; volatile: boolean; via?: ActivePath };
const idle: Descendants = { active: false, expires: Infinity, volatile: false };
const skipped = { ...idle, included: false, directActive: false };
export type SessionChildWalk = {
  readonly activeOnly?: true;
  memo?: LinkedWork & {
    revision: object;
    now: number;
    source: SessionListRowContext;
    runRevision: object;
    context: SessionListRowContext;
    descendants: Map<string, Descendants>;
  };
};
type Contribution = {
  link: Link;
  included: boolean;
  active: boolean | undefined;
  directActive: boolean;
  expires: number;
  volatile: boolean;
};
type View = {
  excluded?: ReadonlySet<string>;
  active: number;
  directActive: number;
  keys?: string[];
  keysDirty: boolean;
  value?: SessionChildActivity;
};
type Parent = {
  revision: object;
  generation: Row["generation"];
  links: MaterializedRow["materialized"]["source"]["childLinks"];
  children: Map<string, Contribution>;
  dirty: Set<string>;
  byKey: Map<string, Contribution[]>;
  views: Map<object | undefined, View>;
  nextExpiry: number;
  sampledAt: number;
};
const EMPTY: SessionChildActivity = {
  revision: {},
  childSessions: undefined,
  hasActiveSubagentRun: false,
};
const childId = (link: ChildIdentity) =>
  `${link.agentId ?? ""}\0${link.storePath ?? ""}\0${link.key}`;

export function createSessionRowChildActivity(
  readChildren: (link: ChildIdentity) => readonly Link[],
) {
  const parents = new Map<string, Parent>();
  const dependents = new Map<string, Set<Parent>>();
  let agentRevision = readAgentRunIndexVersion();
  let reservationRevision = readSwarmReservationRevision();
  function readableLinks(links: readonly Link[], canRead?: CanReadChild) {
    if (!canRead || !links.length) {
      return links;
    }
    const hidden = new Set<string>();
    for (const link of links) {
      if (!canRead(link.key, link.entry, link.agentId, link.storePath)) {
        hidden.add(link.key);
      }
    }
    return hidden.size ? links.filter((link) => !hidden.has(link.key)) : links;
  }
  function activityLinks(
    parent: ChildIdentity,
    links: readonly Link[],
    placement?: PlacementChildren,
  ) {
    if (!placement) {
      return links;
    }
    const retained = links.filter((link) =>
      shouldPropagateChildActivity(link.key, link.entry, parent.key),
    );
    const added = placement(parent.key);
    if (!added?.length) {
      return retained;
    }
    const keys = new Set(retained.map((link) => link.key));
    return [
      ...retained,
      ...(projectSessionRowChildLinks(added.filter((link) => !keys.has(link.key))) ?? []),
    ];
  }
  let revision: object | undefined;
  function prepareWalk(
    parentId: string,
    source: SessionListRowContext,
    now: number,
    scope: SessionChildWalk,
    linked?: LinkedWork,
  ) {
    const { canRead, runningChild, executionOnly, placement } = linked ?? {};
    const activeOnly = linked && scope.activeOnly;
    let memo = scope.memo;
    if (
      !memo ||
      memo.revision !== revision ||
      memo.now !== now ||
      memo.source !== source ||
      memo.runRevision !== source.subagentRuns.revision ||
      memo.canRead !== canRead ||
      memo.runningChild !== runningChild ||
      memo.executionOnly !== executionOnly ||
      memo.placement !== placement
    ) {
      memo = scope.memo = {
        ...linked,
        revision: (revision ??= {}),
        now,
        source,
        runRevision: source.subagentRuns.revision,
        context: linked ? source : { ...source, subagentRuns: source.subagentRuns.atTime(now) },
        descendants: new Map(),
      };
    }
    const { context, descendants } = memo;
    const path = new Set([parentId]);
    let cycles = 0;
    function projectChild(
      link: Link,
      parentKey: string,
      includeInactive = false,
    ): Omit<Contribution, "link"> & { via?: ActivePath } {
      const id = childId(link);
      if (executionOnly && !executionOnly(link, id)) {
        return skipped;
      }
      if (path.has(id)) {
        cycles++;
        return skipped;
      }
      const executing = runningChild?.(link, parentKey) === true;
      if (activeOnly) {
        const direct =
          !executionOnly && !executing
            ? projectPreparedSessionChild(
                link,
                parentKey,
                now,
                context,
                false,
                Boolean(canRead),
                false,
              )
            : undefined;
        const nested = executing || direct?.active ? idle : readDescendants(link, id);
        if (!executing && !nested.active && !direct?.active) {
          return skipped;
        }
        const contribution = direct?.active
          ? direct
          : projectSessionChildContribution(link, parentKey, now, context, true, executing);
        return { ...idle, ...contribution, via: { id, next: nested.via } };
      }
      const nested = readDescendants(link, id);
      const contribution = executionOnly
        ? projectSessionChildContribution(
            link,
            parentKey,
            now,
            context,
            executing || nested.active,
            executing,
          )
        : projectPreparedSessionChild(
            link,
            parentKey,
            now,
            context,
            executing || nested.active,
            Boolean(canRead),
            includeInactive,
          );
      return {
        ...contribution,
        expires: Math.min(
          nested.expires,
          context.subagentRuns.nextChangeAt(link.key, Boolean(canRead)),
          sessionChildLinkExpiresAt(link.key, link.entry, context.subagentRuns, now),
        ),
        volatile: nested.volatile || context.subagentRuns.hasUnendedRuns(link.key),
      };
    }
    function readDescendants(link: Link, id: string) {
      let cached = descendants.get(id);
      for (let step = cached?.via; step; step = step.next) {
        if (path.has(step.id)) {
          cached = undefined;
          break;
        }
      }
      if (cached) {
        return cached;
      }
      const before = cycles;
      path.add(id);
      const nested = walkChildren(link);
      path.delete(id);
      if (cycles === before) {
        descendants.set(id, nested);
      }
      return nested;
    }
    function walkChildren(parent: ChildIdentity, publishedLinks?: readonly Link[]): Descendants {
      let active = false;
      let expires = Infinity;
      let volatile = false;
      for (const link of activityLinks(
        parent,
        publishedLinks ?? readableLinks(readChildren(parent), canRead),
        placement,
      )) {
        const child = projectChild(link, parent.key);
        active ||=
          child.active === true &&
          (child.included ||
            (placement !== undefined && link.entry.$sidebarParentKey === parent.key));
        if (activeOnly) {
          if (active) {
            return { ...idle, active, via: child.via };
          }
          continue;
        }
        expires = Math.min(expires, child.expires);
        volatile ||= child.volatile;
        if (active && publishedLinks) {
          break;
        }
      }
      return !active && expires === Infinity && !volatile ? idle : { active, expires, volatile };
    }
    return { projectChild, walkChildren };
  }
  function invalidate(key?: string) {
    revision = undefined;
    for (const parent of key === undefined ? parents.values() : (dependents.get(key) ?? [])) {
      if (key === undefined) {
        for (const child of parent.children.values()) {
          parent.dirty.add(child.link.key);
        }
      } else {
        parent.dirty.add(key);
      }
    }
  }
  function remove(record: Pick<Row, "agentId" | "key" | "storeTarget">) {
    const id = identity(record);
    const parent = parents.get(id);
    if (!parent) {
      return;
    }
    for (const child of parent.children.values()) {
      const owners = dependents.get(child.link.key);
      owners?.delete(parent);
      if (!owners?.size) {
        dependents.delete(child.link.key);
      }
    }
    revision = undefined;
    parents.delete(id);
  }
  return {
    readLinkedSubagentWork(
      this: void,
      parent: ChildIdentity,
      context: SessionListRowContext,
      now: number,
      canRead?: CanReadChild,
      publishedLinks?: readonly Link[],
      runningChild?: RunningChild,
      executionOnly: LinkedWork["executionOnly"] = false,
      placement?: PlacementChildren,
      scope: SessionChildWalk = {},
    ) {
      const walk = prepareWalk(childId(parent), context, now, scope, {
        canRead,
        runningChild,
        executionOnly,
        placement,
      });
      const { active, expires: expiresAt } = walk.walkChildren(parent, publishedLinks);
      return { active, expiresAt };
    },
    invalidate,
    invalidateRuntime(keys?: Iterable<string>) {
      revision = undefined;
      if (keys) {
        for (const key of keys) {
          invalidate(key);
        }
      } else {
        invalidate();
      }
      agentRevision = readAgentRunIndexVersion();
    },
    remove,
    clear() {
      revision = undefined;
      parents.clear();
      dependents.clear();
    },
    read(
      record: MaterializedRow,
      context: SessionListRowContext,
      now: number,
      excluded?: ReadonlySet<string>,
      exclusionRevision?: object,
      scope?: SessionChildWalk,
    ): SessionChildActivity {
      if (agentRevision !== readAgentRunIndexVersion()) {
        invalidate();
        agentRevision = readAgentRunIndexVersion();
      }
      if (reservationRevision !== readSwarmReservationRevision()) {
        revision = undefined;
        for (const parent of parents.values()) {
          for (const child of parent.children.values()) {
            if (child.volatile) {
              parent.dirty.add(child.link.key);
            }
          }
        }
        reservationRevision = readSwarmReservationRevision();
      }
      if (!record.materialized.source.childLinks?.length) {
        remove(record);
        return EMPTY;
      }
      const viewKey = excluded ? exclusionRevision : undefined;
      const id = identity(record);
      let parent = parents.get(id);
      if (parent?.generation !== record.generation) {
        remove(record);
        parent = undefined;
      }
      if (!parent) {
        parent = {
          revision: {},
          generation: record.generation,
          links: undefined,
          children: new Map(),
          byKey: new Map(),
          dirty: new Set(),
          views: new Map(),
          nextExpiry: Infinity,
          sampledAt: now,
        };
        parents.set(id, parent);
      }
      const links = record.materialized.source.childLinks;
      if (parent.links !== links) {
        const next = new Map<string, Contribution>();
        for (const link of links ?? []) {
          const key = childId(link);
          const previous = parent.children.get(key);
          const child = previous ?? {
            link,
            included: false,
            active: undefined,
            directActive: false,
            expires: Infinity,
            volatile: false,
          };
          if (!previous || !isDeepStrictEqual(previous.link, link)) {
            parent.dirty.add(link.key);
          }
          child.link = link;
          next.set(key, child);
          let owners = dependents.get(link.key);
          if (!owners) {
            dependents.set(link.key, (owners = new Set()));
          }
          owners.add(parent);
        }
        let structureChanged = next.size !== parent.children.size;
        const previousOrder = parent.children.keys();
        for (const key of next.keys()) {
          if (key !== previousOrder.next().value) {
            structureChanged = true;
          }
        }
        for (const [key, child] of parent.children) {
          if (!next.has(key)) {
            for (const view of parent.views.values()) {
              if (child.included && child.active && !view.excluded?.has(child.link.key)) {
                view.active--;
                view.directActive -= Number(child.directActive);
              }
            }
          }
        }
        if (structureChanged) {
          parent.revision = {};
          for (const view of parent.views.values()) {
            view.keysDirty = true;
            view.value = undefined;
          }
        }
        parent.byKey = new Map();
        parent.nextExpiry = Infinity;
        for (const child of next.values()) {
          parent.nextExpiry = Math.min(parent.nextExpiry, child.expires);
          const siblings = parent.byKey.get(child.link.key) ?? [];
          siblings.push(child);
          parent.byKey.set(child.link.key, siblings);
        }
        for (const child of parent.children.values()) {
          if (!parent.byKey.has(child.link.key)) {
            const owners = dependents.get(child.link.key);
            owners?.delete(parent);
            if (!owners?.size) {
              dependents.delete(child.link.key);
            }
          }
        }
        parent.children = next;
        parent.links = links;
      }
      if (now < parent.sampledAt || now > parent.nextExpiry) {
        for (const child of parent.children.values()) {
          if (now < parent.sampledAt || now > child.expires) {
            parent.dirty.add(child.link.key);
          }
        }
      }
      if (parent.dirty.size) {
        const { projectChild } = prepareWalk(id, context, now, scope ?? {});
        let recomputeExpiry = now < parent.sampledAt || now > parent.nextExpiry;
        for (const key of parent.dirty) {
          for (const child of parent.byKey.get(key) ?? []) {
            const { link } = child;
            const {
              included,
              active: propagated,
              directActive,
              expires: expiry,
              volatile,
            } = projectChild(link, record.key, true);
            if (
              included !== child.included ||
              propagated !== child.active ||
              directActive !== child.directActive
            ) {
              parent.revision = {};
              for (const view of parent.views.values()) {
                if (view.excluded?.has(link.key)) {
                  continue;
                }
                view.active +=
                  (included && propagated ? 1 : 0) - (child.included && child.active ? 1 : 0);
                view.directActive +=
                  Number(included && directActive) - Number(child.included && child.directActive);
                if (included !== child.included) {
                  view.keysDirty = true;
                }
              }
            }
            child.included = included;
            child.active = propagated;
            child.directActive = directActive;
            if (child.expires === parent.nextExpiry && expiry !== child.expires) {
              recomputeExpiry = true;
            }
            child.expires = expiry;
            parent.nextExpiry = Math.min(parent.nextExpiry, expiry);
            child.volatile = volatile;
          }
        }
        if (recomputeExpiry) {
          parent.nextExpiry = Infinity;
          for (const child of parent.children.values()) {
            parent.nextExpiry = Math.min(parent.nextExpiry, child.expires);
          }
        }
        parent.dirty.clear();
      }
      parent.sampledAt = now;
      let view = parent.views.get(viewKey);
      if (!view) {
        if (parent.views.size === MAX_SESSION_ROW_AUDIENCES) {
          parent.views.delete(parent.views.keys().next().value);
        }
        view = { excluded, active: 0, directActive: 0, keysDirty: true };
        for (const child of parent.children.values()) {
          if (child.included && child.active && !excluded?.has(child.link.key)) {
            view.active++;
            view.directActive += Number(child.directActive);
          }
        }
        parent.views.set(viewKey, view);
      }
      if (!view.value || view.value.revision !== parent.revision) {
        if (view.keysDirty) {
          const keys = [];
          for (const child of parent.children.values()) {
            if (child.included && !view.excluded?.has(child.link.key)) {
              keys.push(child.link.key);
            }
          }
          view.keys = keys.length ? keys : undefined;
          view.keysDirty = false;
        }
        view.value = {
          revision: parent.revision,
          childSessions: view.keys,
          hasActiveSubagentRun: view.active > 0,
          hasDirectlyWorkingChild: view.directActive > 0,
        };
      }
      return view.value;
    },
  };
}

export function createSessionRowChildProjection(params: {
  context(): SessionListRowContext;
  matching(query: Query, kind?: string): Row[];
  referenced(reference: string): Row | undefined;
  readChildLinks(row: Row): ProjectedSessionRowChildLinks;
}) {
  const readChildren = (link: ChildIdentity) =>
    params
      .matching({ key: link.key, agentId: link.agentId, storePath: link.storePath })
      .flatMap((row) => params.readChildLinks(row));
  const activity = createSessionRowChildActivity(readChildren);
  const visibility = createSessionRowChildVisibility();
  function clear() {
    activity.clear();
    visibility.clear();
  }
  function invalidate(key?: string) {
    visibility.invalidate(key);
    if (key === undefined) {
      activity.invalidate();
      return;
    }
    const seen = new Set<string>();
    const pending = [key];
    for (const child of pending) {
      if (seen.has(child)) {
        continue;
      }
      seen.add(child);
      activity.invalidate(child);
      for (const row of params.matching({ key: child })) {
        for (const ref of row.parents) {
          const parent = params.referenced(ref);
          if (parent) {
            pending.push(parent.key);
          }
        }
      }
    }
  }
  const readChildActivity = (
    record: MaterializedRow,
    now: number,
    excluded?: ReadonlySet<string>,
    revision?: object,
    scope?: SessionChildWalk,
  ) => {
    const owner = record.privateSource ? createSessionRowChildActivity(readChildren) : activity;
    return owner.read(record, params.context(), now, excluded, revision, scope);
  };
  return {
    clear,
    invalidate,
    remove(row: Row) {
      invalidate(row.key);
      activity.remove(row);
      visibility.remove(row);
    },
    replace(row: Row) {
      invalidate(row.key);
      if (row.entry?.archivedAt !== undefined && !row.materialized) {
        activity.remove(row);
        visibility.remove(row);
      }
    },
    mark(change: SessionRowChange) {
      if (!("all" in change)) {
        invalidate(change.sessionKey);
        if (change.scope === "runtime") {
          if (change.runtimeSession) {
            for (const row of params.matching({ key: change.runtimeSession.sessionId }, "id")) {
              invalidate(row.key);
            }
          }
          activity.invalidateRuntime([]);
        }
        return;
      }
      if (change.factsInvalidated) {
        clear();
        return;
      }
      if (change.scope === "agent-runs") {
        const keys = change.runtimeSession
          ? params.matching({ key: change.runtimeSession.sessionId }, "id").map((row) => row.key)
          : undefined;
        if (keys) {
          for (const key of keys) {
            invalidate(key);
          }
        }
        activity.invalidateRuntime(keys);
      } else if (
        change.scope !== "subagent-runs" &&
        change.scope !== "worker-environments" &&
        change.scope !== "worker-placements" &&
        change.scope !== "sessions" &&
        change.scope !== "catalog"
      ) {
        clear();
      }
    },
    readers: {
      readLinkedSubagentWork: activity.readLinkedSubagentWork,
      readChildVisibility: (...args: Parameters<typeof visibility.read>) => {
        const owner = args[0].privateSource ? createSessionRowChildVisibility() : visibility;
        return owner.read(...args);
      },
      readChildActivity,
      present(record: MaterializedRow, options: SnapshotOptions = {}) {
        const now = options.now ?? Date.now();
        return present(record, params.context(), {
          ...options,
          now,
          childActivity:
            options.childActivity ??
            readChildActivity(
              record,
              now,
              options.excludedChildKeys,
              options.excludedChildKeys ? {} : undefined,
            ),
        });
      },
    },
  };
}
