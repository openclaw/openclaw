import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { readSessionChangedEvent, reconcileSessionChangedRow } from "../lib/sessions/reconcile.ts";
import { normalizeAgentId, parseAgentSessionKey } from "../lib/sessions/session-key.ts";
import { sessionChangedSnapshots } from "../lib/sessions/session-row-reconcile.ts";

function withSnapshotAncestors(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return snapshot;
  }
  const event = snapshot as Record<string, unknown>;
  if (
    Array.isArray(event.ancestorSessions) ||
    !event.session ||
    typeof event.session !== "object"
  ) {
    return snapshot;
  }
  return { ...event, ancestorSessions: [] };
}

/** Tracks per-agent session rows across agent switches and live Gateway events for chip-mode unread dots. */
export class SidebarOtherAgentUnread {
  private readonly byAgent = new Map<string, Map<string, GatewaySessionRow>>();

  constructor(private readonly changed: () => void) {}

  rowsForAgent(agentId: string): readonly GatewaySessionRow[] | null {
    const rows = this.byAgent.get(normalizeAgentId(agentId));
    return rows ? [...rows.values()] : null;
  }

  observeAgentList(agentId: string, result: SessionsListResult): void {
    const normalized = normalizeAgentId(agentId);
    const next = new Map<string, GatewaySessionRow>();
    for (const row of result.sessions) {
      if (row.key && !row.isDock) {
        next.set(row.key, row);
      }
    }
    this.byAgent.set(normalized, next);
  }

  observeEvent(payload: unknown, defaultAgentId?: string | null): void {
    let changed = false;
    for (const rawSnapshot of sessionChangedSnapshots(payload)) {
      const snapshot = withSnapshotAncestors(rawSnapshot);
      const info = readSessionChangedEvent(snapshot);
      if (!info?.key) {
        continue;
      }
      const rawAgentId =
        info.agentId ?? parseAgentSessionKey(info.key)?.agentId ?? defaultAgentId ?? null;
      if (!rawAgentId) {
        continue;
      }
      const agentId = normalizeAgentId(rawAgentId);
      const agentRows = this.byAgent.get(agentId);
      const existing = agentRows?.get(info.key);
      const reconciled = reconcileSessionChangedRow(existing, snapshot, {
        selectedGlobalAgentId: agentId,
        archivedFilter: "all",
        admitSnapshot: true,
      });
      if (reconciled.deletedKey) {
        if (agentRows?.delete(reconciled.deletedKey) || agentRows?.delete(info.key)) {
          changed = true;
        }
        continue;
      }
      const nextRow = reconciled.row ?? reconciled.admittedRow;
      if (!nextRow) {
        continue;
      }
      if (nextRow.isDock) {
        if (agentRows?.delete(nextRow.key) || agentRows?.delete(info.key)) {
          changed = true;
        }
        continue;
      }
      if (nextRow === existing) {
        continue;
      }
      let target = agentRows;
      if (!target) {
        target = new Map<string, GatewaySessionRow>();
        this.byAgent.set(agentId, target);
      }
      target.set(nextRow.key, nextRow);
      changed = true;
    }
    if (changed) {
      this.changed();
    }
  }

  pruneAgents(retainedAgentIds: ReadonlySet<string>): void {
    let changed = false;
    for (const agentId of this.byAgent.keys()) {
      if (!retainedAgentIds.has(agentId)) {
        this.byAgent.delete(agentId);
        changed = true;
      }
    }
    if (changed) {
      this.changed();
    }
  }

  clear(): void {
    if (this.byAgent.size > 0) {
      this.byAgent.clear();
      this.changed();
    }
  }
}
