import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import { showToast } from "../toast.ts";
import type { SessionPatchResult, SessionPatchRoute } from "./patch.ts";
import type { readSessionChangedEvent } from "./reconcile.ts";
import {
  normalizeAgentId,
  resolveUiConversationIdentity,
  resolveUiSelectedGlobalAgentId,
} from "./session-key.ts";
import { prepareSessionDeferredMutation } from "./session-mutation-operations.ts";
import type {
  SessionConnectionOwner,
  SessionDeleteBatchResult,
  SessionDeleteOptions,
  SessionDeleteOutcome,
  SessionDeleteTarget,
  SessionGateway,
  SessionListScope,
  SessionRefreshOutcome,
  SessionRowTarget,
  SessionState,
} from "./session-types.ts";

export type Deletion = {
  target: SessionDeleteTarget;
  sessionId?: string;
  phase: "pending" | "confirmed" | "rollback";
  owner: DeletionOwner;
  rows: WeakMap<object, { row: GatewaySessionRow; index: number }>;
  operation?: Promise<SessionDeleteOutcome>;
  deferredToken?: symbol;
  archiveBeforeDelete?: boolean;
};

type DeletionOwner = {
  sessionId?: string;
  revision: number;
  withdrawnThrough?: number;
  active?: Deletion;
  records: Set<Deletion>;
};

type DeletionHost = {
  defer: ApplicationGateway["defer"];
  connection: SessionConnectionOwner;
  patchNow: (...args: Parameters<SessionPatchRoute>) => Promise<SessionPatchResult | null>;
  snapshot: () => SessionGateway["snapshot"];
  requestRevision: () => number;
  readState: () => SessionState;
  publish: (state: SessionState, source?: "operation") => void;
  publishedRow: (
    matches: (row: GatewaySessionRow, agentId?: string | null) => boolean,
  ) => GatewaySessionRow | undefined;
  redecorateLists: () => void;
  invalidateLists: () => void;
  reconcileMutation: (agentId?: string | null) => Promise<SessionRefreshOutcome>;
  reconcilePreviousConnection: (
    scope: NonNullable<ReturnType<SessionConnectionOwner["capture"]>>,
    agentId?: string | null,
  ) => Promise<boolean>;
  retire: (key: string) => void;
};

export type SessionDeletionOperationsHost = Pick<
  DeletionHost,
  "connection" | "snapshot" | "patchNow" | "reconcileMutation" | "reconcilePreviousConnection"
> & {
  owns: (deletion: Deletion) => boolean;
  rollback: (deletion: Deletion) => void;
  confirm: (deletion: Deletion, key: string) => void;
  reportError: (message: string) => void;
};

export function createSessionDeletions(host: DeletionHost) {
  let retainedOwner: { scope: SessionListScope } = { scope: {} };
  const deletions = new Map<string, DeletionOwner>();
  /** Every live record; deletionState() reads only these and their owners. */
  const live = new Set<Deletion>();
  let rowIdentityScope: readonly unknown[] | undefined;
  let rowIdentities = new WeakMap<
    GatewaySessionRow,
    { key: string; agentId: string | null | undefined; identity: string }
  >();
  const prepareIdentity = (snapshot = host.snapshot()) => {
    const selectedAgentId = resolveUiSelectedGlobalAgentId(snapshot);
    return (key: string, agentId?: string | null) => {
      const canonical = resolveUiConversationIdentity(snapshot, key, agentId);
      return `${canonical.sessionKey}\0${canonical.agentId ?? normalizeAgentId(agentId ?? selectedAgentId)}`;
    };
  };
  const prepareRowIdentity = () => {
    const snapshot = host.snapshot();
    const defaults = snapshot.hello?.snapshot?.sessionDefaults;
    const scope = [
      snapshot.assistantAgentId,
      defaults !== undefined,
      defaults?.defaultAgentId,
      defaults?.mainKey,
      defaults?.mainSessionKey,
    ];
    if (!rowIdentityScope || scope.some((value, index) => value !== rowIdentityScope![index])) {
      rowIdentityScope = scope;
      rowIdentities = new WeakMap();
    }
    const identify = prepareIdentity(snapshot);
    return (row: GatewaySessionRow, ownerAgentId?: string | null) => {
      const agentId = row.agentId ?? ownerAgentId;
      const cached = rowIdentities.get(row);
      if (cached && cached.key === row.key && cached.agentId === agentId) {
        return cached.identity;
      }
      const identity = identify(row.key, agentId);
      rowIdentities.set(row, { key: row.key, agentId, identity });
      return identity;
    };
  };
  const identity = (key: string, agentId?: string | null) => prepareIdentity()(key, agentId);
  const find = (owner: DeletionOwner | undefined, sessionId?: string) => {
    for (const deletion of owner?.records ?? []) {
      if (sessionId && deletion.sessionId === sessionId) {
        return deletion;
      }
    }
    return owner?.active;
  };
  const owns = (deletion: Deletion) =>
    deletions.get(identity(deletion.target.key, deletion.target.agentId)) === deletion.owner &&
    deletion.owner.records.has(deletion);
  const acceptsGeneration = (owner: DeletionOwner | undefined, sessionId?: string) =>
    !owner?.sessionId || !sessionId || owner.sessionId === sessionId;
  const withdrawn = (owner: DeletionOwner | undefined, revision: number) =>
    owner?.withdrawnThrough !== undefined && revision <= owner.withdrawnThrough;
  const reportError = (message: string) => {
    host.publish({ ...host.readState(), error: message }, "operation");
    showToast({ severity: "error", message });
  };
  const stateOf = (deletion: Deletion | undefined, sessionId?: string) => {
    if (
      !deletion ||
      deletion.phase === "rollback" ||
      !(sessionId && deletion.sessionId
        ? sessionId === deletion.sessionId
        : deletion.owner.active === deletion)
    ) {
      return undefined;
    }
    return deletion.phase;
  };
  const publish = (confirmed?: Deletion) => {
    host.publish({
      ...host.readState(),
      deletedSessions:
        confirmed && confirmed.owner.active === confirmed
          ? [
              {
                key: confirmed.target.key,
                ...(confirmed.target.agentId ? { agentId: confirmed.target.agentId } : {}),
                retireBeforeRevision: Date.now(),
              },
            ]
          : [],
    });
    host.redecorateLists();
  };
  const ownerFor = (target: SessionDeleteTarget, observed?: string | null) => {
    const id = identity(target.key, target.agentId);
    let owner = deletions.get(id);
    if (!owner) {
      owner = { revision: host.requestRevision(), records: new Set() };
      deletions.set(id, owner);
    }
    const currentId =
      observed ??
      owner.sessionId ??
      host.publishedRow((row, agentId) => identity(row.key, row.agentId ?? agentId) === id)
        ?.sessionId;
    return { owner, currentId };
  };
  const begin = (target: SessionDeleteTarget): Deletion => {
    const { owner, currentId } = ownerFor(target);
    owner.sessionId ??= currentId;
    const sessionId = target.expectedSessionId ?? currentId;
    const existing = find(owner, sessionId);
    if (
      existing &&
      (owner.active === existing || existing.phase === "pending") &&
      (!sessionId || existing.sessionId === sessionId)
    ) {
      return existing;
    }
    const deletion: Deletion = { target, sessionId, owner, phase: "pending", rows: new WeakMap() };
    if (acceptsGeneration(owner, sessionId)) {
      owner.active = deletion;
      owner.sessionId = sessionId;
      owner.revision = host.requestRevision();
    }
    owner.records.add(deletion);
    live.add(deletion);
    return deletion;
  };
  const rollback = (deletion: Deletion) => {
    if (!owns(deletion) || deletion.phase === "confirmed") {
      return;
    }
    deletion.phase = "rollback";
    host.redecorateLists();
    deletion.owner.records.delete(deletion);
    live.delete(deletion);
    if (deletion.owner.active === deletion) {
      deletion.owner.active = undefined;
    }
    publish();
    host.invalidateLists();
  };
  const confirm = (deletion: Deletion, key: string) => {
    if (deletion.phase === "confirmed") {
      return;
    }
    deletion.phase = "confirmed";
    if (!deletion.sessionId) {
      deletion.owner.revision = host.requestRevision();
    }
    deletion.rows = new WeakMap();
    if (deletion.owner.active === deletion) {
      host.retire(key);
    }
    publish(deletion);
  };
  const operationsHost: SessionDeletionOperationsHost = {
    connection: host.connection,
    snapshot: host.snapshot,
    patchNow: host.patchNow,
    reconcileMutation: host.reconcileMutation,
    reconcilePreviousConnection: host.reconcilePreviousConnection,
    owns,
    rollback,
    confirm,
    reportError,
  };

  const removeMany = async (
    targets: readonly SessionDeleteTarget[],
  ): Promise<SessionDeleteBatchResult> => {
    const scope = host.connection.capture();
    const result: SessionDeleteBatchResult = { deleted: [], errors: [], preservedWorktrees: [] };
    if (targets.length === 0) {
      return result;
    }
    const snapshot = host.snapshot();
    if (!scope || snapshot.deferredIntentCount || snapshot.deferredIntentDraining) {
      for (const target of targets) {
        const record = begin({ ...target });
        if (!record.sessionId?.trim()) {
          rollback(record);
          result.errors.push({
            target,
            error: new Error(
              t("sessionsView.deleteSessionIdentityMissing", { session: target.key }),
            ),
          });
          continue;
        }
        record.target.expectedSessionId ??= record.sessionId;
        const token = Symbol("delete");
        record.deferredToken = token;
        record.phase = "rollback";
        const conversation = resolveUiConversationIdentity(snapshot, target.key, target.agentId);
        const agentId = conversation.agentId ?? normalizeAgentId(target.agentId);
        const lifecycleKey = `sessions.lifecycle:${agentId}:${conversation.sessionKey}`;
        const prepared = prepareSessionDeferredMutation(
          (runtime, replayScope) =>
            runtime.runDeferredSessionDelete(record, replayScope, operationsHost),
          host.connection,
          () => {
            if (record.deferredToken === token) {
              rollback(record);
            }
          },
        );
        if (
          host.defer({
            key: lifecycleKey,
            group: lifecycleKey,
            discardGroup: true,
            preservePosition: true,
            run: prepared.run,
            discard: prepared.discard,
          })
        ) {
          const row = host.publishedRow(
            (candidate) =>
              candidate.key === conversation.sessionKey && candidate.sessionId === record.sessionId,
          );
          if (record.target.archivedOnly && row && !row.archived) {
            record.archiveBeforeDelete = true;
          }
          record.phase = "pending";
          (result.queued ??= []).push(target.key);
        } else {
          prepared.discard();
        }
      }
      publish();
      if (result.errors.length > 0) {
        reportError(result.errors.map(({ error }) => formatUiError(error)).join("; "));
      }
      return result;
    }
    const records = new Map<Deletion, Map<string, SessionDeleteTarget>>();
    for (const target of targets) {
      const record = begin(target);
      const callerTargets = records.get(record) ?? new Map<string, SessionDeleteTarget>();
      callerTargets.set(target.key, target);
      records.set(record, callerTargets);
    }
    publish();
    return retryControlUiImport(() => import("./session-delete-operation.ts")).then(
      ({ settleSessionDeleteBatch }) =>
        settleSessionDeleteBatch(records, targets, scope, operationsHost),
      (error: unknown) => {
        for (const [record, callerTargets] of records) {
          if (!owns(record)) {
            continue;
          }
          rollback(record);
          for (const target of callerTargets.values()) {
            result.errors.push({ target, error });
          }
        }
        if (result.errors.length > 0) {
          reportError(formatUiError(error));
        }
        return result;
      },
    );
  };

  const api = {
    isWithdrawn: (target: { key: string; agentId?: string | null }, revision: number) =>
      withdrawn(deletions.get(identity(target.key, target.agentId)), revision),
    canReadOffline(
      target: SessionRowTarget,
      sessionId: string,
      revision: number,
      completeListRead: number,
    ) {
      const owner = deletions.get(identity(target.key, target.agentId));
      return (
        Math.max(revision, owner?.revision ?? 0) >= completeListRead &&
        !withdrawn(owner, revision) &&
        acceptsGeneration(owner, sessionId) &&
        !stateOf(find(owner, sessionId), sessionId)
      );
    },
    withdrawReads(target: SessionRowTarget, sessionId: string | null) {
      const { owner, currentId } = ownerFor(target, sessionId);
      owner.withdrawnThrough = host.requestRevision();
      return currentId;
    },
    acceptsGeneration: (key: string, sessionId?: string, agentId?: string | null) =>
      acceptsGeneration(deletions.get(identity(key, agentId)), sessionId),
    deletionState: (key: string, agentId?: string | null, sessionId?: string) =>
      live.size === 0
        ? undefined
        : stateOf(find(deletions.get(identity(key, agentId)), sessionId), sessionId),
    deleteMany: removeMany,
    async delete(
      this: void,
      key: string,
      options: SessionDeleteOptions = {},
    ): Promise<SessionDeleteOutcome> {
      const result = await removeMany([{ key, ...options }]);
      if (result.errors.length > 0) {
        throw result.errors[0]!.error;
      }
      return {
        deleted: result.deleted.includes(key),
        ...(result.queued?.includes(key) ? { queued: true as const } : {}),
        ...(result.preservedWorktrees[0]
          ? { worktreePreserved: result.preservedWorktrees[0] }
          : {}),
      };
    },
    applyRetained(
      result: SessionsListResult | null,
      agentId: string | null,
    ): SessionsListResult | null {
      if (retainedOwner.scope.agentId !== (agentId ?? undefined)) {
        retainedOwner = { scope: { agentId: agentId ?? undefined } };
      }
      return api.apply(result, retainedOwner);
    },
    apply(
      result: SessionsListResult | null,
      owner: { scope: SessionListScope },
    ): SessionsListResult | null {
      if (!result || deletions.size === 0) {
        return result;
      }
      const identify = prepareRowIdentity();
      let rows = result.sessions;
      for (const [id, generation] of deletions) {
        for (const deletion of generation.records) {
          const saved = deletion.rows.get(owner);
          if (
            deletion.phase === "rollback" &&
            generation.active === deletion &&
            saved &&
            !rows.some((row) => identify(row, owner.scope.agentId) === id)
          ) {
            if (rows === result.sessions) {
              rows = rows.slice();
            }
            rows.splice(saved.index, 0, saved.row);
          }
        }
      }
      const sessions = rows.filter((row, index) => {
        const generation = deletions.get(identify(row, owner.scope.agentId));
        if (!acceptsGeneration(generation, row.sessionId)) {
          return false;
        }
        const current = find(generation, row.sessionId);
        if (!stateOf(current, row.sessionId)) {
          return true;
        }
        if (current?.phase === "pending") {
          current.rows.set(owner, { row, index });
        }
        return false;
      });
      return sessions.length === result.sessions.length &&
        sessions.every((row, index) => row === result.sessions[index])
        ? result
        : {
            ...result,
            count: sessions.length,
            sessions,
          };
    },
    reconcileList(result: SessionsListResult | null, issuedRevision: number, agentId?: string) {
      if (!result) {
        return result;
      }
      const identify = prepareRowIdentity();
      const sessions = result.sessions.filter((row) => {
        const id = identify(row, agentId);
        let owner = deletions.get(id);
        if (!owner) {
          owner = { revision: issuedRevision, sessionId: row.sessionId, records: new Set() };
          deletions.set(id, owner);
        } else if (withdrawn(owner, issuedRevision) && acceptsGeneration(owner, row.sessionId)) {
          return false;
        } else if (row.sessionId && row.sessionId !== owner.sessionId) {
          if (
            issuedRevision <= owner.revision ||
            find(owner, row.sessionId)?.sessionId === row.sessionId
          ) {
            return false;
          }
          if (owner.active?.phase === "pending" && !owner.active.sessionId) {
            return true;
          }
          if (owner.sessionId) {
            owner.withdrawnThrough = undefined;
          }
          owner.sessionId = row.sessionId;
          owner.active = undefined;
        }
        owner.revision = Math.max(owner.revision, issuedRevision);
        return true;
      });
      return sessions.length === result.sessions.length
        ? result
        : { ...result, sessions, count: sessions.length };
    },
    observe(event: NonNullable<ReturnType<typeof readSessionChangedEvent>>) {
      const { key, agentId, reason, sessionId } = event;
      if (reason === "delete") {
        if (!sessionId) {
          host.invalidateLists();
          return;
        }
        const deletion = begin({
          key,
          expectedSessionId: sessionId,
          ...(agentId ? { agentId } : {}),
        });
        confirm(deletion, key);
      } else if (reason === "create" || reason === "new") {
        const deletion = find(deletions.get(identity(key, agentId)));
        if (deletion?.phase === "confirmed") {
          deletion.owner.active = undefined;
          publish();
        }
      }
    },
    retireConnection(retainDeferred: boolean) {
      for (const [key, owner] of deletions) {
        for (const record of owner.records) {
          if (!retainDeferred || !record.deferredToken || record.operation) {
            if (retainDeferred) {
              rollback(record);
            }
            if (owner.records.delete(record)) {
              live.delete(record);
            }
          }
        }
        if (owner.active && !owner.records.has(owner.active)) {
          owner.active = undefined;
        }
        if (owner.records.size === 0) {
          deletions.delete(key);
        }
      }
    },
    /** Every fact deletionState() reads, by value. */
    facts: () =>
      [...live].map(
        (record) =>
          `deletion\0${record.target.key}\0${record.target.agentId ?? ""}\0${record.phase}\0${record.sessionId ?? ""}\0${record.owner.active === record}\0${record.owner.sessionId ?? ""}`,
      ),
    clear: () => {
      deletions.clear();
      live.clear();
      rowIdentities = new WeakMap();
      rowIdentityScope = undefined;
    },
  };
  return api;
}
