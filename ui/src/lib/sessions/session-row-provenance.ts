import { isValidAgentId } from "@openclaw/normalization-core/agent-id";
import {
  SESSION_DASHBOARD_ROW_FIELDS,
  SESSION_ROW_DETAIL_FIELDS,
  SESSION_SIDEBAR_ROW_FIELDS,
} from "../../../../packages/gateway-protocol/src/session-row-fields.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  isUiGlobalSessionKey,
  normalizeAgentId,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
} from "./session-key.ts";
import { isShallowEqualSessionRow } from "./session-row-equality.ts";

const enrichmentFields = [
  "derivedTitle",
  "lastMessagePreview",
  "lastAssistantMessage",
  "activitySummary",
] as const;

const compactFields = [...enrichmentFields, ...SESSION_ROW_DETAIL_FIELDS];

type Sample = Pick<GatewaySessionRow, "snapshotAt" | "updatedAt"> & { revision: number };

function newerThan(a: Sample, b: Sample) {
  if (a.snapshotAt !== undefined && b.snapshotAt !== undefined) {
    const delta =
      Math.max(a.snapshotAt, a.updatedAt ?? -Infinity) -
      Math.max(b.snapshotAt, b.updatedAt ?? -Infinity);
    if (delta || a.snapshotAt !== b.snapshotAt) {
      return delta ? delta > 0 : a.snapshotAt > b.snapshotAt;
    }
  }
  return a.updatedAt != null && b.updatedAt != null && a.updatedAt !== b.updatedAt
    ? a.updatedAt > b.updatedAt
    : a.revision >= b.revision;
}

function buildRowIdentity(row: GatewaySessionRow, agentId: string | null): string | null {
  return !row.sessionId?.trim() || (isUiGlobalSessionKey(row.key) && !agentId)
    ? null
    : JSON.stringify([normalizeDefaultMainSessionAliasForUi(row.key), agentId, row.sessionId]);
}

export function createSessionRowProvenance() {
  type Observation = {
    facts: Sample;
    children: Sample;
    archived?: boolean | "all";
    agentId: string | null;
    identity?: string | null;
    cleared?: ReadonlySet<string>;
  };
  type Absorbed = { held: Observation; incoming: Observation; agentId?: string | null };
  let observations = new WeakMap<GatewaySessionRow, Observation>();
  let absorbed = new WeakMap<GatewaySessionRow, WeakMap<GatewaySessionRow, Absorbed>>();
  const owner = (row: GatewaySessionRow, agentId?: string | null) => {
    const resolved =
      observations.get(row)?.agentId ??
      parseAgentSessionKey(row.key)?.agentId ??
      row.agentId?.trim() ??
      agentId?.trim();
    return resolved ? normalizeAgentId(resolved) : null;
  };
  const identity = (row: GatewaySessionRow, agentId?: string | null) => {
    const observation = observations.get(row);
    if (observation?.agentId && observation.identity !== undefined) {
      return observation.identity;
    }
    const key = buildRowIdentity(row, owner(row, agentId));
    if (observation?.agentId) {
      observation.identity = key;
    }
    return key;
  };
  const rowRevision = (row: GatewaySessionRow) => observations.get(row)?.facts.revision ?? 0;
  const sample = ({ snapshotAt, updatedAt }: GatewaySessionRow, revision = 0): Sample => ({
    snapshotAt,
    updatedAt,
    revision,
  });
  const observeReadRow = (
    row: GatewaySessionRow,
    revision: number,
    agentId?: string | null,
    archived?: boolean | "all",
    snapshotAt?: number,
  ) => {
    const previous = observations.get(row);
    const facts = sample(row, revision);
    facts.snapshotAt = snapshotAt ?? previous?.facts.snapshotAt ?? row.snapshotAt;
    const resolved = owner(row, agentId);
    observations.set(row, {
      facts,
      children: previous?.children ?? facts,
      agentId: resolved,
      identity:
        previous?.facts.revision === revision && previous.agentId === resolved
          ? previous.identity
          : undefined,
      archived: archived ?? previous?.archived,
    });
  };
  return {
    owner,
    identity,
    inheritRow: (row: GatewaySessionRow, source: GatewaySessionRow | undefined) => {
      if (observations.has(row)) {
        return row;
      }
      if (source && identity(row, owner(source)) === identity(source)) {
        const observed = observations.get(source);
        if (observed) {
          observations.set(row, observed);
        }
      }
      return row;
    },
    mergeRow: (
      current: GatewaySessionRow,
      offered: GatewaySessionRow,
      agentId?: string | null,
    ): GatewaySessionRow => {
      if (current === offered) {
        return current;
      }
      const held = observations.get(current);
      const incoming = observations.get(offered);
      const settled = absorbed.get(current)?.get(offered);
      if (
        settled &&
        settled.held === held &&
        settled.incoming === incoming &&
        settled.agentId === agentId
      ) {
        return current;
      }
      const key = identity(current, agentId);
      if (!key || key !== identity(offered, agentId)) {
        return current;
      }
      const newer = newerThan(incoming?.facts ?? sample(offered), held?.facts ?? sample(current))
        ? offered
        : current;
      const older = newer === offered ? current : offered;
      let observation = observations.get(newer);
      const olderValues: Record<string, unknown> = older;
      let next = newer === current ? undefined : { ...newer, key: current.key };
      const projectedFields =
        newer.rowMode === "dashboard"
          ? SESSION_DASHBOARD_ROW_FIELDS
          : newer.rowMode === "sidebar"
            ? SESSION_SIDEBAR_ROW_FIELDS
            : null;
      const fields = projectedFields
        ? [...enrichmentFields, ...Object.keys(older).filter((name) => !projectedFields.has(name))]
        : newer.rowMode === "compact"
          ? compactFields
          : enrichmentFields;
      for (const field of fields) {
        const value = olderValues[field];
        if (
          value !== undefined &&
          !Object.hasOwn(next ?? current, field) &&
          !observation?.cleared?.has(field)
        ) {
          next ??= { ...current };
          const nextValues: Record<string, unknown> = next;
          nextValues[field] = value;
        }
      }
      const scoped = held?.archived !== undefined && incoming?.archived !== undefined;
      const different = scoped && held.archived !== incoming.archived;
      if (scoped) {
        const fromOffer = !different && newerThan(incoming.children, held.children);
        const links = fromOffer ? offered : current;
        if (links !== newer) {
          next ??= { ...current };
          for (const field of ["childSessions", "categorizedChildSessions"] as const) {
            if (links[field]) {
              next[field] = links[field];
            } else {
              delete next[field];
            }
          }
          if (links.sidebarMoves) {
            next.sidebarMoves = links.sidebarMoves;
          } else {
            delete next.sidebarMoves;
          }
          const source = newer === offered ? incoming : held;
          const children = fromOffer ? incoming.children : held.children;
          observation =
            source.facts === held.facts &&
            children === held.children &&
            source.agentId === held.agentId &&
            source.identity === held.identity &&
            source.cleared === held.cleared
              ? held
              : { ...source, archived: held.archived, children };
        }
      }
      const swarm = (next ?? current).swarm;
      if (swarm && older.swarm) {
        const groups = swarm.groups.slice();
        for (const [index, group] of swarm.groups.entries()) {
          if (group.children !== undefined) {
            continue;
          }
          const previous = older.swarm.groups.find((item) => item.groupId === group.groupId);
          if (
            previous?.children &&
            JSON.stringify({ ...group, children: undefined }) ===
              JSON.stringify({ ...previous, children: undefined })
          ) {
            groups[index] = { ...group, children: previous.children };
          }
        }
        next ??= { ...current };
        next.swarm = { ...swarm, groups };
      }
      let result = current;
      if (next) {
        if (
          (!different && next.snapshotAt !== current.snapshotAt) ||
          !isShallowEqualSessionRow(next, current)
        ) {
          result = next;
        }
        if (observation) {
          observations.set(result, observation);
        }
      }
      if (result === current && held && incoming && observations.get(current) === held) {
        let offers = absorbed.get(current);
        if (!offers) {
          offers = new WeakMap();
          absorbed.set(current, offers);
        }
        offers.set(offered, { held, incoming, agentId });
      }
      return result;
    },
    observeReadRow,
    observeReadIdentity: (row: GatewaySessionRow, revision: number) => {
      const known = observations.get(row)?.identity;
      observeReadRow(row, revision, row.agentId);
      const observed = observations.get(row)!;
      const key = known ?? buildRowIdentity(row, observed.agentId);
      if (isValidAgentId(observed.agentId)) {
        observed.identity = key;
      }
      return key;
    },
    observeClears: (
      row: GatewaySessionRow,
      fields: readonly string[],
      previous?: GatewaySessionRow,
    ) => {
      const cleared = new Set(observations.get(row)?.cleared);
      const values: Record<string, unknown> = row;
      for (const field of fields) {
        if (values[field] === undefined) {
          Reflect.deleteProperty(row, field);
          cleared.add(field);
        }
      }
      const observation = observations.get(row);
      if (!observation) {
        return;
      }
      const held = previous && observations.get(previous);
      const confirmed = fields.includes("childSessions");
      const facts = observation.facts;
      const children = confirmed ? facts : (held?.children ?? observation.children);
      observations.set(row, { ...observation, facts, cleared, children });
      if (
        confirmed &&
        previous &&
        held &&
        newerThan(children, held.children) &&
        isShallowEqualSessionRow(row, previous)
      ) {
        observations.set(previous, { ...held, children });
      }
    },
    rowRevision,
    reset: () => {
      observations = new WeakMap();
      absorbed = new WeakMap();
    },
    bindOwner: (row: GatewaySessionRow, agentId?: string | null) => {
      if (!observations.has(row)) {
        observeReadRow(row, 0, agentId);
      }
    },
    hasObservation: (row: GatewaySessionRow) => rowRevision(row) > 0,
  };
}
