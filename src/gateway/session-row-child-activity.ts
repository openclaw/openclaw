import { isDeepStrictEqual } from "node:util";
import { readSwarmReservationRevision } from "../agents/subagents/swarm/swarm-scheduler.js";
import { readAgentRunIndexVersion } from "../infra/agent-run-registry.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { MAX_SESSION_ROW_AUDIENCES } from "../shared/session-list-limits.js";
import { createSessionRowChildVisibility } from "./session-row-child-visibility.js";
import {
  hasEntry,
  identity,
  present,
  type EntryRow,
  type MaterializedRow,
  type Row,
  type Query,
  type SnapshotOptions,
} from "./session-row-projection-record.js";
import type { SessionChildActivity, SessionListRowContext } from "./session-utils-contracts.js";
import { sessionChildLinkExpiresAt, type SessionChildLink } from "./session-utils-core.js";
import {
  projectPreparedSessionChild,
  projectSessionChildContribution,
} from "./session-utils-display.js";
import { projectSessionRowChildLinks } from "./session-utils-projection.js";

type Link = NonNullable<MaterializedRow["materialized"]["source"]["childLinks"]>[number];
type ChildIdentity = Pick<Link, "key" | "agentId" | "storePath">;
type CanReadChild = Parameters<ReturnType<typeof createSessionRowChildVisibility>["read"]>[2];
type RunningChild = (link: Link, parentKey: string) => boolean;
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

/** The resident projection updates child contributions; consumers reuse their visible aggregate. */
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
    // One unreadable physical link excludes the key for this parent at every depth.
    const hidden = new Set<string>();
    for (const link of links) {
      if (!canRead(link.key, link.entry, link.agentId, link.storePath)) {
        hidden.add(link.key);
      }
    }
    return hidden.size ? links.filter((link) => !hidden.has(link.key)) : links;
  }
  function projectChild(
    link: Link,
    parentKey: string,
    context: SessionListRowContext,
    now: number,
    path: Set<string>,
    canRead?: CanReadChild,
    runningChild?: RunningChild,
    executionOnly = false,
  ): Omit<Contribution, "link"> {
    const id = childId(link);
    if (path.has(id)) {
      return {
        included: false,
        active: false,
        directActive: false,
        expires: Infinity,
        volatile: false,
      };
    }
    path.add(id);
    let activeDescendant = false;
    let expires = Math.min(
      context.subagentRuns.nextChangeAt(link.key, Boolean(canRead)),
      sessionChildLinkExpiresAt(link.key, link.entry, context.subagentRuns, now),
    );
    let volatile = context.subagentRuns.hasUnendedRuns(link.key);
    for (const child of readableLinks(readChildren(link), canRead)) {
      const descendant = projectChild(
        child,
        link.key,
        context,
        now,
        path,
        canRead,
        runningChild,
        executionOnly,
      );
      activeDescendant ||= descendant.included && descendant.active === true;
      expires = Math.min(expires, descendant.expires);
      volatile ||= descendant.volatile;
    }
    path.delete(id);
    const executing = runningChild?.(link, parentKey) === true;
    return {
      ...(!executionOnly
        ? projectPreparedSessionChild(
            link,
            parentKey,
            now,
            context,
            activeDescendant || executing,
            Boolean(canRead),
          )
        : projectSessionChildContribution(
            link,
            parentKey,
            now,
            context,
            activeDescendant || executing,
            executing,
          )),
      expires,
      volatile,
    };
  }
  function invalidate(key?: string) {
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
    parents.delete(id);
  }
  return {
    // Cold selection has committed links even before their parent has a display row.
    readLinkedSubagentWork(
      this: void,
      parent: ChildIdentity,
      context: SessionListRowContext,
      now: number,
      canRead?: CanReadChild,
      publishedLinks?: readonly Link[],
      runningChild?: RunningChild,
      executionOnly = false,
    ) {
      let active = false;
      let expiresAt = Infinity;
      const path = new Set([childId(parent)]);
      // Publication supplies its already authorized direct links. Selection starts from metadata.
      for (const link of publishedLinks ?? readableLinks(readChildren(parent), canRead)) {
        const child = projectChild(
          link,
          parent.key,
          context,
          now,
          path,
          canRead,
          runningChild,
          executionOnly,
        );
        active ||= child.included && child.active === true;
        expiresAt = Math.min(expiresAt, child.expires);
        if (active && publishedLinks) {
          // Presentation consumes the work flag; only list selection schedules a deadline.
          break;
        }
      }
      return { active, expiresAt };
    },
    invalidate,
    invalidateRuntime(keys?: Iterable<string>) {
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
      parents.clear();
      dependents.clear();
    },
    read(
      record: MaterializedRow,
      context: SessionListRowContext,
      now: number,
      excluded?: ReadonlySet<string>,
      exclusionRevision?: object,
    ): SessionChildActivity {
      if (agentRevision !== readAgentRunIndexVersion()) {
        invalidate();
        agentRevision = readAgentRunIndexVersion();
      }
      if (reservationRevision !== readSwarmReservationRevision()) {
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
        const subagentRuns = context.subagentRuns.atTime(now);
        let recomputeExpiry = now < parent.sampledAt || now > parent.nextExpiry;
        for (const key of parent.dirty) {
          for (const child of parent.byKey.get(key) ?? []) {
            const { link } = child;
            // Stored child chains need the same effective activity as registry
            // chains, even when their intermediate rows are not in the UI window.
            const {
              included,
              active: propagated,
              directActive,
              expires: expiry,
              volatile,
            } = projectChild(
              link,
              record.key,
              { ...context, subagentRuns },
              now,
              new Set([
                childId({
                  key: record.key,
                  agentId: record.agentId,
                  storePath: record.storeTarget.storePath,
                }),
              ]),
            );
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
        // Match the bounded audience history of child authorization; never retain clients.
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

/** Resolve physical parent links for a live worker without enumerating its siblings. */
export function createSessionRowWorkParentReader(
  referenced: (reference: string) => Row | undefined,
  matching: (query: { key: string }) => Row[],
) {
  return (row: EntryRow, canRead?: CanReadChild) => {
    const parents = Array.from(row.parents, referenced).filter(hasEntry);
    if (!parents.length || !canRead) {
      return parents;
    }
    // As in the downward view, an unreadable physical duplicate excludes that
    // child's key for its parent. Only exact-key competitors can affect this edge.
    let hiddenParents: Set<Row> | undefined;
    for (const other of matching({ key: row.key })) {
      if (
        other.entry &&
        !canRead(other.key, other.entry, other.agentId, other.storeTarget.storePath)
      ) {
        if (other === row) {
          return [];
        }
        for (const ref of other.parents) {
          const hidden = referenced(ref);
          if (hidden) {
            (hiddenParents ??= new Set()).add(hidden);
          }
        }
      }
    }
    return hiddenParents ? parents.filter((parent) => !hiddenParents.has(parent)) : parents;
  };
}

/** Bind derived child facts to the resident projection's publications and disposal. */
export function createSessionRowChildProjection(params: {
  context(): SessionListRowContext;
  matching(this: void, query: Query, kind?: string): Row[];
  referenced(this: void, reference: string): Row | undefined;
  readChildLinks(row: Row): readonly SessionChildLink[];
}) {
  const readChildren = (link: ChildIdentity) =>
    params
      .matching({ key: link.key, agentId: link.agentId, storePath: link.storePath })
      .flatMap((row) => projectSessionRowChildLinks(params.readChildLinks(row)) ?? []);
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
  ) => {
    const owner = record.privateSource ? createSessionRowChildActivity(readChildren) : activity;
    return owner.read(record, params.context(), now, excluded, revision);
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
        // Archive pages release display custody independently of the stored row generation.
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
          // Both runtime keys and session-ID aliases have invalidated their ancestors.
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
      readLinkedWorkParents: createSessionRowWorkParentReader(params.referenced, params.matching),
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
