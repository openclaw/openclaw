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

export function createSessionRowProvenance() {
  type Observation = {
    facts: Sample;
    children: Sample;
    archived?: boolean | "all";
    agentId: string | null;
    identity?: string | null;
    cleared?: ReadonlySet<string>;
  };
  let observations = new WeakMap<GatewaySessionRow, Observation>();
  type Absorbed = { held: Observation; incoming: Observation; agentId?: string | null };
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
    const resolved = owner(row, agentId);
    const key =
      !row.sessionId?.trim() || (isUiGlobalSessionKey(row.key) && !resolved)
        ? null
        : JSON.stringify([normalizeDefaultMainSessionAliasForUi(row.key), resolved, row.sessionId]);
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
    observations.set(row, {
      facts,
      children: previous?.children ?? facts,
      agentId: owner(row, agentId),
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
      if (
        !identity(current, agentId) ||
        identity(current, agentId) !== identity(offered, agentId)
      ) {
        return current;
      }
      const newer = newerThan(incoming?.facts ?? sample(offered), held?.facts ?? sample(current))
        ? offered
        : current;
      const older = newer === offered ? current : offered;
      const olderValues: Record<string, unknown> = older;
      const next = { ...newer, key: current.key };
      for (const field of [
        ...enrichmentFields,
        ...(newer.rowMode === "dashboard" || newer.rowMode === "sidebar"
          ? Object.keys(older).filter(
              (name) =>
                !(
                  newer.rowMode === "sidebar"
                    ? SESSION_SIDEBAR_ROW_FIELDS
                    : SESSION_DASHBOARD_ROW_FIELDS
                ).has(name),
            )
          : newer.rowMode === "compact"
            ? SESSION_ROW_DETAIL_FIELDS
            : []),
      ]) {
        if (
          !Object.hasOwn(next, field) &&
          !observations.get(newer)?.cleared?.has(field) &&
          olderValues[field] !== undefined
        ) {
          Object.assign(next, { [field]: olderValues[field] });
        }
      }
      const scoped = held?.archived !== undefined && incoming?.archived !== undefined;
      const different = scoped && held.archived !== incoming.archived;
      let observation = observations.get(newer);
      if (scoped) {
        const fromOffer = !different && newerThan(incoming.children, held.children);
        const links = fromOffer ? offered : current;
        if (links !== newer) {
          if (links.childSessions) {
            next.childSessions = links.childSessions;
          } else {
            delete next.childSessions;
          }
          const source = newer === offered ? incoming : held;
          const children = fromOffer ? incoming.children : held.children;
          observation =
            source.facts === held.facts &&
            children === held.children &&
            source.agentId === held.agentId &&
            source.cleared === held.cleared
              ? held
              : { ...source, archived: held.archived, children };
        }
      }
      if (next.swarm && older.swarm) {
        next.swarm = {
          ...next.swarm,
          groups: next.swarm.groups.map((group) => {
            const previous = older.swarm?.groups.find((item) => item.groupId === group.groupId);
            return group.children === undefined &&
              previous?.children &&
              JSON.stringify({ ...group, children: undefined }) ===
                JSON.stringify({ ...previous, children: undefined })
              ? { ...group, children: previous.children }
              : group;
          }),
        };
      }
      const result =
        (different || next.snapshotAt === current.snapshotAt) &&
        isShallowEqualSessionRow(next, current)
          ? current
          : next;
      if (observation) {
        observations.set(result, observation);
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
