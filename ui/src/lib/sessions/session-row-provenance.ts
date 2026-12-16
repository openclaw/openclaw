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

type Sample = Pick<GatewaySessionRow, "snapshotAt" | "updatedAt">;

function isNewerSample(
  current: Sample,
  offered: Sample,
  currentRevision: number,
  offeredRevision: number,
) {
  if (current.snapshotAt !== undefined && offered.snapshotAt !== undefined) {
    const currentAt = Math.max(current.snapshotAt, current.updatedAt ?? -Infinity);
    const offeredAt = Math.max(offered.snapshotAt, offered.updatedAt ?? -Infinity);
    if (currentAt !== offeredAt) {
      return offeredAt > currentAt;
    }
    if (current.snapshotAt !== offered.snapshotAt) {
      return offered.snapshotAt > current.snapshotAt;
    }
  }
  if (
    current.updatedAt != null &&
    offered.updatedAt != null &&
    current.updatedAt !== offered.updatedAt
  ) {
    return offered.updatedAt > current.updatedAt;
  }
  return offeredRevision >= currentRevision;
}

export function createSessionRowProvenance() {
  type Observation = {
    revision: number;
    archived?: boolean | "all";
    childSample?: Sample & { revision: number };
    agentId: string | null;
    identity?: string | null;
    cleared?: ReadonlySet<string>;
  };
  let observations = new WeakMap<GatewaySessionRow, Observation>();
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
  const rowRevision = (row: GatewaySessionRow) => observations.get(row)?.revision ?? 0;
  const childSample = (row: GatewaySessionRow) =>
    observations.get(row)?.childSample ?? {
      snapshotAt: row.snapshotAt,
      updatedAt: row.updatedAt,
      revision: rowRevision(row),
    };
  const observeReadRow = (
    row: GatewaySessionRow,
    revision: number,
    agentId?: string | null,
    archived?: boolean | "all",
  ) => {
    observations.set(row, {
      revision,
      agentId: owner(row, agentId),
      archived: archived ?? observations.get(row)?.archived,
      childSample: observations.get(row)?.childSample,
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
      if (
        current === offered ||
        !identity(current, agentId) ||
        identity(current, agentId) !== identity(offered, agentId)
      ) {
        return current;
      }
      const newer = isNewerSample(current, offered, rowRevision(current), rowRevision(offered))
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
      const held = observations.get(current);
      const incoming = observations.get(offered);
      let children = newer;
      if (held?.archived !== undefined && incoming?.archived !== undefined) {
        if (held.archived !== incoming.archived) {
          children = current;
        } else if (held.childSample || incoming.childSample) {
          children = isNewerSample(
            held.childSample ?? current,
            incoming.childSample ?? offered,
            held.childSample?.revision ?? held.revision,
            incoming.childSample?.revision ?? incoming.revision,
          )
            ? offered
            : current;
        }
        if (children.childSessions === undefined) {
          delete next.childSessions;
        } else {
          next.childSessions = children.childSessions;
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
        next.snapshotAt === current.snapshotAt && isShallowEqualSessionRow(next, current)
          ? current
          : next;
      const observation = observations.get(newer);
      if (observation) {
        const childObservation = observations.get(children);
        observations.set(
          result,
          children === newer || !childObservation
            ? observation
            : {
                ...observation,
                archived: childObservation.archived,
                childSample: childSample(children),
              },
        );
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
      const confirmed = fields.includes("childSessions");
      const sample = confirmed
        ? undefined
        : previous
          ? childSample(previous)
          : observation.childSample;
      if (cleared.size || sample !== observation.childSample) {
        observations.set(row, { ...observation, cleared, childSample: sample });
      }
      if (confirmed && previous && isShallowEqualSessionRow(row, previous)) {
        const held = observations.get(previous);
        const prior = childSample(previous);
        if (held && isNewerSample(prior, row, prior.revision, observation.revision)) {
          observations.set(previous, { ...held, childSample: childSample(row) });
        }
      }
    },
    rowRevision,
    reset: () => {
      observations = new WeakMap();
    },
    bindOwner: (row: GatewaySessionRow, agentId?: string | null) => {
      if (!observations.has(row)) {
        observeReadRow(row, 0, agentId);
      }
    },
    hasObservation: (row: GatewaySessionRow) => rowRevision(row) > 0,
  };
}
