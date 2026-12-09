import { ErrorCodes, GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionsResolveResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { isGatewayAccessDeniedError } from "../../lib/gateway-errors.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import {
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveUiSessionRowAgentId,
} from "../../lib/sessions/session-key.ts";
import {
  parseSessionChangedEvent,
  sessionChangedSnapshots,
} from "../../lib/sessions/session-row-reconcile.ts";
import type { SessionConnectionScope, SessionRowTarget } from "../../lib/sessions/session-types.ts";
import { isSubagentsPanelSession } from "./chat-spawned-subagent.ts";
import type {
  SubagentsPanelChildren,
  SubagentsPanelChildrenSnapshot,
} from "./subagents-panel-children.ts";

type DetailConfirmation = {
  settled: boolean;
  invalidated?: boolean;
  requestedCover?: boolean;
  session?: GatewaySessionRow | null;
  targets: SessionRowTarget[];
  anchor?: string;
  outside?: boolean;
};

type ParentScope = {
  agentId: string;
  includeDescendants: boolean;
  query: { spawnedBy: string; agentId?: string };
};

/** Keep detail open across partial pages until the viewer's exact row or ancestry proves it has left the panel. */
export class SubagentsPanelSelection {
  target: SessionRowTarget | null = null;
  private input?: ParentScope;
  private scope: SessionConnectionScope | null = null;
  private children?: SubagentsPanelChildren;
  private snapshot?: SubagentsPanelChildrenSnapshot;
  private readonly placements = new Map<string, SubagentsPanelChildrenSnapshot["rows"][number]>();
  private missingInspection?: DetailConfirmation;
  private unwatch?: () => void;

  constructor(
    private readonly sessions: SessionCapability,
    private readonly changed: () => void,
  ) {}

  get complete(): boolean {
    return Boolean(this.snapshot?.hasCompleteRoster && !this.missingInspection);
  }

  select(key: string | null, agentId?: string): void {
    const target = key
      ? {
          key,
          agentId: normalizeAgentId(
            agentId ?? parseAgentSessionKey(key)?.agentId ?? this.input?.agentId ?? "main",
          ),
        }
      : null;
    if (this.target?.key === target?.key && this.target?.agentId === target?.agentId) {
      return;
    }
    this.target = target;
    this.missingInspection = undefined;
    this.watchDeletion();
    this.checkInspectedMembership();
    this.changed();
  }

  attach(
    input: ParentScope,
    scope: SessionConnectionScope,
    children: SubagentsPanelChildren,
  ): void {
    if (
      this.input &&
      (this.input.query.spawnedBy !== input.query.spawnedBy || this.input.agentId !== input.agentId)
    ) {
      this.target = null;
    }
    this.input = input;
    this.scope = scope;
    this.children = children;
    this.watchDeletion();
  }

  parentOf(key: string): string | undefined {
    return this.placements.get(key)?.parentKey;
  }

  accept(snapshot: SubagentsPanelChildrenSnapshot): void {
    this.snapshot = snapshot;
    this.placements.clear();
    for (const placement of snapshot.rows) {
      this.placements.set(placement.session.key, placement);
    }
    this.checkInspectedMembership();
    this.dismissAbsent();
  }

  private watchDeletion(): void {
    this.unwatch?.();
    this.unwatch =
      this.scope && this.target
        ? this.sessions.subscribe(() => {
            if (this.dismissAbsent()) {
              this.changed();
            }
          })
        : undefined;
  }

  private dismissAbsent(): boolean {
    if (
      !this.target ||
      !(this.detailAbsent(this.target.key) || (this.snapshot?.error && !this.snapshot.rows.length))
    ) {
      return false;
    }
    this.target = null;
    this.missingInspection = undefined;
    this.unwatch?.();
    this.unwatch = undefined;
    return true;
  }

  refresh(): void {
    if (this.missingInspection?.settled) {
      this.missingInspection = undefined;
    }
    this.checkInspectedMembership();
  }

  handleEvent(event: GatewayEventFrame): void {
    if (event.event !== "sessions.changed" || !this.target) {
      return;
    }
    const info = parseSessionChangedEvent(event.payload)?.[0];
    const inspected = this.target?.key;
    const envelope = asOptionalRecord(event.payload);
    const targets = this.missingInspection?.targets ?? [];
    const coversAgent = (agent: string, changed: unknown) =>
      typeof changed !== "string" || normalizeAgentId(changed) === normalizeAgentId(agent);
    if (
      inspected &&
      !this.placements.has(inspected) &&
      ((!info &&
        envelope &&
        targets.some((target) => coversAgent(target.agentId, envelope.agentId))) ||
        sessionChangedSnapshots(event.payload).some((payload) => {
          const changed = parseSessionChangedEvent(payload)?.[0];
          return (
            changed &&
            !changed.isAncestorReference &&
            targets.some(
              (target) =>
                areUiSessionKeysEquivalent(target.key, changed.key) &&
                coversAgent(target.agentId, changed.agentId),
            )
          );
        }))
    ) {
      // A selected off-page row has no window publication to repair its descriptor.
      // Changes during its exact read coalesce into one following read.
      if (this.missingInspection && !this.missingInspection.settled) {
        this.missingInspection.invalidated = true;
      } else {
        this.missingInspection = undefined;
        this.checkInspectedMembership();
      }
    }
  }

  retire(): void {
    this.scope = null;
    this.children = undefined;
    this.snapshot = undefined;
    this.placements.clear();
    this.missingInspection = undefined;
    this.unwatch?.();
    this.unwatch = undefined;
  }

  private confirmedDetailDeletion(key: string, agentId?: string): boolean {
    if (
      key !== this.target?.key ||
      !this.scope ||
      !this.sessions.isConnectionScopeCurrent(this.scope)
    ) {
      return false;
    }
    const check = this.missingInspection;
    const row =
      this.placements.get(key)?.session ??
      (check?.settled && !check.invalidated ? check.session : undefined);
    // An off-page key can already name a successor while its descriptor is pending.
    if (!row?.sessionId) {
      return false;
    }
    const owner = resolveUiSessionRowAgentId(row, agentId ?? this.input?.agentId ?? "main");
    return (
      this.sessions.deletionState(key, owner) === "confirmed" &&
      this.sessions.deletionState(key, owner, row.sessionId) === "confirmed"
    );
  }

  private detailAbsent(key: string): boolean {
    if (this.target?.key !== key) {
      return false;
    }
    if (this.confirmedDetailDeletion(key)) {
      return true;
    }
    const check = this.missingInspection;
    if (!check?.settled || check.invalidated || check.session === undefined) {
      return false;
    }
    if (
      check.session === null ||
      check.session.archived ||
      !isSubagentsPanelSession(check.session)
    ) {
      return true;
    }
    // A disappearing coordinator can still be waiting on its covering branch read.
    return (
      check.outside === true &&
      !check.targets.some(({ key: parent }) => this.children?.awaitsBranchAbsence(parent))
    );
  }

  private async readInspectionTarget(
    target: SessionRowTarget,
    scope: SessionConnectionScope,
    current: () => boolean,
  ) {
    try {
      return (await this.sessions.describe(target, { client: scope.client, refresh: true }))
        .session;
    } catch (error) {
      if (isGatewayAccessDeniedError(error)) {
        return null;
      }
      if (
        current() &&
        error instanceof GatewayProtocolRequestError &&
        error.gatewayCode === ErrorCodes.INVALID_REQUEST
      ) {
        // A hidden descriptor shares INVALID_REQUEST with malformed requests.
        // Exact discovery filters by visibility and distinguishes a missing key.
        const result = await scope.client
          .request<SessionsResolveResult>("sessions.resolve", {
            reference: { key: target.key },
            agentId: target.agentId,
            includeGlobal: true,
            includeUnknown: true,
            allowMissing: true,
          })
          .catch(() => undefined);
        if (result?.ok === false && !result.candidates?.length) {
          return null;
        }
      }
      return undefined;
    }
  }

  private async confirmInspection(
    check: DetailConfirmation,
    scope: SessionConnectionScope,
    current: () => boolean,
  ) {
    const input = this.input;
    if (!input) {
      return;
    }
    const root = input.query;
    let uncertain = false;
    // Walk only this inspection's unknown physical owners; a repeated target closes a cycle.
    const add = (key: string, agentId: string) => {
      if (
        !check.targets.some(
          (target) => target.agentId === agentId && areUiSessionKeysEquivalent(target.key, key),
        )
      ) {
        check.targets.push({ key, agentId });
      }
    };
    for (const target of check.targets) {
      if (!current()) {
        return;
      }
      const session = await this.readInspectionTarget(target, scope, current);
      if (!current()) {
        return;
      }
      if (target === check.targets[0]) {
        check.session = session;
      }
      if (session === undefined) {
        uncertain = true;
        continue;
      }
      if (session === null || session.archived || !isSubagentsPanelSession(session)) {
        continue;
      }
      const parents = session.childOwnerSessionKeys ?? [
        session.controlOwnerSessionKey ?? session.spawnedBy,
        session.parentSessionKey,
      ];
      if (!session.childOwnerSessionKeys && !parents.some(Boolean)) {
        uncertain = true;
      }
      for (const parent of parents) {
        if (!parent) {
          continue;
        }
        const agent =
          parseAgentSessionKey(parent)?.agentId ??
          resolveUiSessionRowAgentId(session, target.agentId);
        if (
          areUiSessionKeysEquivalent(parent, root.spawnedBy) &&
          (!root.agentId || root.agentId === agent)
        ) {
          check.anchor = root.spawnedBy;
          return;
        }
        if (input.includeDescendants) {
          const placed = this.placements.get(parent);
          if (placed && resolveUiSessionRowAgentId(placed.session, input.agentId) === agent) {
            check.anchor = parent;
            return;
          }
          add(parent, agent);
        }
      }
    }
    check.outside = !uncertain;
  }

  private checkInspectedMembership(): void {
    const key = this.target?.key;
    const agentId = this.target?.agentId;
    if (!key || !agentId || !this.scope) {
      return;
    }
    if (this.placements.has(key)) {
      this.missingInspection = undefined;
      return;
    }
    if (this.snapshot?.error || !this.snapshot?.hasResult) {
      return;
    }
    const previous = this.missingInspection;
    const anchor = previous?.anchor;
    if (
      previous &&
      (!anchor ||
        !this.input ||
        areUiSessionKeysEquivalent(anchor, this.input.query.spawnedBy) ||
        this.placements.has(anchor))
    ) {
      if (previous.settled && anchor && !previous.requestedCover && this.children) {
        // Mark before starting reads: a synchronous window publication can reenter here.
        previous.requestedCover = true;
        if (!this.children.repairMissingChild(anchor, this.placements.get(anchor)?.parentKey)) {
          previous.requestedCover = false;
        }
      }
      return;
    }
    const check: DetailConfirmation = {
      settled: false,
      targets: [{ key, agentId }],
    };
    this.missingInspection = check;
    const scope = this.scope;
    const current = () =>
      this.scope === scope &&
      this.sessions.isConnectionScopeCurrent(scope) &&
      this.missingInspection === check;
    void this.confirmInspection(check, this.scope, () => current() && !check.invalidated).finally(
      () => {
        if (!current()) {
          return;
        }
        check.settled = true;
        if (check.invalidated) {
          this.missingInspection = undefined;
        }
        this.checkInspectedMembership();
        this.dismissAbsent();
        this.changed();
      },
    );
  }
}
