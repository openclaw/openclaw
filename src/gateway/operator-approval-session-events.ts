import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  PendingApprovalSnapshot,
  SessionApprovalEvent,
  SessionApprovalReplay,
} from "../../packages/gateway-protocol/src/index.js";
import { getRuntimeConfig } from "../config/io.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { resolveApprovalSourceStreamKey } from "./approval-session-audience.js";
import { normalizeControlUiBasePath } from "./control-ui-shared.js";
import {
  canSubscribeOperatorApprovals,
  participationExecApprovalRecipient,
} from "./exec-approval-delivery.js";
import type {
  ExecApprovalManager,
  OperatorApprovalLifecycleEvent,
} from "./exec-approval-manager.js";
import {
  approvalSnapshotForReleasedClient,
  revealParticipationApprovalDetail,
  supportsApprovalReviewEvidence,
} from "./exec-approval-participation-detail.js";
import {
  canObserveParticipationExecApproval,
  canResolveParticipationExecApproval,
  participationApprovalTurnActor,
} from "./exec-approval-participation.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import {
  canAccessOperatorApproval,
  canReviewOperatorApproval,
} from "./operator-approval-authorization.js";
import {
  isRemoteApprovalRequester,
  listRemoteApprovalsOf,
} from "./operator-approval-requester-access.js";
import {
  matchesOperatorApprovalReviewerBinding,
  type OperatorApprovalExecSelection,
} from "./operator-approval-reviewer-binding.js";
import { projectOperatorApprovalSnapshot } from "./operator-approval-snapshot.js";
import {
  listPendingOperatorApprovals,
  prepareOperatorApprovalReplay,
  type OperatorApprovalRecord,
} from "./operator-approval-store.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import type { SessionMessageSubscriberRegistry } from "./server-chat-state.js";
import {
  canAccessInvitedApprovalSession,
  prepareProjectedApprovalSessionAccess,
  readOperatorApprovalRequestSource,
} from "./server-methods/approval-record-lookup.js";
import type { GatewayClient, PreparedSessionApprovalReplay } from "./server-methods/types.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const MAX_SESSION_APPROVAL_REPLAY = 1_000;
const MAX_IDLE_REPLAY_SCOPES = 64;
const isParticipationApprovalKind = (
  kind: OperatorApprovalRecord["kind"],
): kind is "exec" | "plugin" => kind === "exec" || kind === "plugin";
type ApprovalReplaySnapshot = Omit<PreparedSessionApprovalReplay, "release"> & {
  records: OperatorApprovalRecord[];
  reusable: boolean;
};
type ApprovalReplayScope = {
  sessionKey: string;
  reviewerDeviceId: string | undefined;
  execApprovalSelection?: OperatorApprovalExecSelection;
  references: number;
  revision: number;
  preparation?: Promise<ApprovalReplaySnapshot>;
  completed?: ApprovalReplaySnapshot;
};

type OperatorApprovalSessionEventRuntime = {
  publish: (event: OperatorApprovalLifecycleEvent) => void;
  replay: (
    sessionKey: string,
    client: GatewayClient | null,
  ) => Promise<PreparedSessionApprovalReplay>;
};

function resolveApprovalSourceStreamKeyForRecord(record: OperatorApprovalRecord): string | null {
  return (
    record.audienceSessionKeys[0] ??
    (record.source.sessionKey
      ? resolveApprovalSourceStreamKey(record.source.sessionKey, record.source.agentId)
      : null)
  );
}

export function createOperatorApprovalSessionEventRuntime(params: {
  clients: Iterable<GatewayClient>;
  sessionMessageSubscribers: Pick<SessionMessageSubscriberRegistry, "getApprovals">;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  controlUiBasePath?: string;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  reconcileTerminal?: (record: OperatorApprovalRecord) => boolean | Promise<boolean>;
  getLiveManager?: (
    kind: OperatorApprovalRecord["kind"],
  ) => Pick<ExecApprovalManager<unknown>, "runtimeEpoch" | "getLiveSnapshot"> | undefined;
  isCurrent?: () => boolean;
}): OperatorApprovalSessionEventRuntime {
  const controlUiBasePath = normalizeControlUiBasePath(params.controlUiBasePath);
  const replayScopes = new Map<string, ApprovalReplayScope>();
  const idleScopes = new Map<string, ApprovalReplayScope>();
  const participationApprovals = new Map<string, Set<string>>();
  const trackParticipationApproval = (record: OperatorApprovalRecord, bound: boolean) => {
    for (const sessionKey of record.audienceSessionKeys) {
      const ids = participationApprovals.get(sessionKey);
      if (bound) {
        participationApprovals.set(sessionKey, (ids ?? new Set()).add(record.id));
      } else if (ids?.delete(record.id) && ids.size === 0) {
        participationApprovals.delete(sessionKey);
      }
    }
  };

  const approvalRecipient = (record: OperatorApprovalRecord) => {
    const manager = params.getLiveManager?.(record.kind);
    const live = manager?.getLiveSnapshot(record.id);
    const participation = isParticipationApprovalKind(record.kind)
      ? participationExecApprovalRecipient(manager, record.id)
      : undefined;
    return (client: GatewayClient | null) =>
      Boolean(
        params.isCurrent?.() !== false &&
        live?.suppressDelivery !== true &&
        !client?.invalidated &&
        (record.kind !== "exec" ||
          !params.getLiveManager ||
          (live &&
            manager?.runtimeEpoch === record.runtimeEpoch &&
            params.getLiveManager(record.kind) === manager &&
            manager.getLiveSnapshot(record.id) === live)) &&
        (participation
          ? client && participation(client)
          : canAccessInvitedApprovalSession({
              cfg: getRuntimeConfig(),
              client,
              ...readOperatorApprovalRequestSource(record),
              prepared: prepareProjectedApprovalSessionAccess({
                cfg: getRuntimeConfig(),
                client,
                projection: params.getSessionRowProjection?.(),
              }),
            }) && canAccessOperatorApproval({ client, binding: record })),
      );
  };

  const participantProjection = (record: OperatorApprovalRecord, sessionKey: string) => {
    const manager = isParticipationApprovalKind(record.kind)
      ? params.getLiveManager?.(record.kind)
      : undefined;
    const live = manager?.getLiveSnapshot(record.id);
    if (
      !live?.participation ||
      resolveApprovalSourceStreamKey(live.participation.sessionKey, record.source.agentId) !==
        sessionKey ||
      !record.source.runId ||
      manager?.runtimeEpoch !== record.runtimeEpoch
    ) {
      return undefined;
    }
    const canReceive = (client: GatewayClient | null) =>
      params.isCurrent?.() !== false &&
      params.getLiveManager?.(record.kind) === manager &&
      manager.getLiveSnapshot(record.id) === live &&
      canObserveParticipationExecApproval(live, client);
    const event: Extract<SessionApprovalEvent, { phase: "participant" }> = {
      phase: "participant",
      sessionKey,
      updatedAtMs: record.updatedAtMs,
      approvalId: record.id,
      runId: record.source.runId,
      participantId: live.participation.participantProfileId,
      status: record.status === "pending" ? "pending" : "terminal",
      expiresAtMs: record.expiresAtMs,
    };
    return { event, canReceive };
  };

  const authorizedRecipients = (
    sessionKey: string,
    canReceive: (client: GatewayClient) => boolean,
  ): ReadonlySet<string> => {
    const subscribed = params.sessionMessageSubscribers.getApprovals(sessionKey);
    if (subscribed.size === 0) {
      return subscribed;
    }
    const recipients = new Set<string>();
    for (const client of params.clients) {
      const connId = client.connId;
      if (!client.invalidated && connId && subscribed.has(connId) && canReceive(client)) {
        recipients.add(connId);
      }
    }
    return recipients;
  };

  const publish = (event: OperatorApprovalLifecycleEvent): void => {
    for (const [key, scope] of replayScopes) {
      if (
        event.record.audienceSessionKeys.includes(scope.sessionKey) &&
        (scope.execApprovalSelection?.include.includes(event.record.id) ||
          scope.execApprovalSelection?.exclude.includes(event.record.id) ||
          scope.reviewerDeviceId === undefined ||
          matchesOperatorApprovalReviewerBinding(event.record, scope.reviewerDeviceId) ||
          (scope.execApprovalSelection?.ordinary !== false &&
            [...params.clients].some(
              (client) =>
                client.connect.device?.id?.trim() === scope.reviewerDeviceId &&
                isRemoteApprovalRequester(event.record.id, client),
            )))
      ) {
        scope.revision += 1;
        scope.preparation = undefined;
        scope.completed = undefined;
        if (scope.references === 0) {
          idleScopes.delete(key);
          replayScopes.delete(key);
        }
      }
    }
    const source = event.record.source;
    const pending = event.phase === "pending" && event.record.status === "pending";
    const manager = params.getLiveManager?.(event.record.kind);
    const live = pending ? manager?.getLiveSnapshot(event.record.id) : undefined;
    const request = asOptionalObjectRecord(live?.request);
    const livePending = Boolean(
      manager?.runtimeEpoch === event.record.runtimeEpoch &&
      live &&
      live.resolvedAtMs === undefined &&
      live.expiresAtMs > Date.now() &&
      request?.runId === source.runId &&
      request?.sessionId === source.sessionId &&
      request?.sessionKey === source.sessionKey,
    );
    if (
      params.getLiveManager &&
      params.isCurrent?.() !== false &&
      source.runId &&
      source.sessionId &&
      (pending ? livePending : event.record.status !== "pending")
    ) {
      emitAgentEvent({
        runId: source.runId,
        sessionId: source.sessionId,
        ...(source.sessionKey ? { sessionKey: source.sessionKey } : {}),
        stream: "execution",
        data: { approval: { id: event.record.id, state: pending ? "pending" : "resolved" } },
      });
    }
    const snapshot = projectOperatorApprovalSnapshot(event.record, controlUiBasePath);
    const boundRecord = manager?.getLiveSnapshot(event.record.id);
    if (boundRecord?.suppressDelivery === true) {
      return;
    }
    if (isParticipationApprovalKind(event.record.kind)) {
      trackParticipationApproval(event.record, pending && boundRecord?.participation !== undefined);
    }
    const turnActor = participationApprovalTurnActor(boundRecord);
    const approval =
      snapshot &&
      revealParticipationApprovalDetail(
        {
          ...snapshot,
          ...(turnActor ? { turnActor } : {}),
          ...(snapshot.status === "pending" && boundRecord?.participation
            ? { canDecide: true }
            : {}),
        },
        boundRecord,
        true,
      );
    if (!approval || event.record.audienceSessionKeys.length === 0) {
      return;
    }
    const sourceStreamKey = resolveApprovalSourceStreamKeyForRecord(event.record);
    const canReceive = approvalRecipient(event.record);
    const participationApprovalRecipient = isParticipationApprovalKind(event.record.kind)
      ? participationExecApprovalRecipient(manager, event.record.id)
      : undefined;
    for (const sessionKey of event.record.audienceSessionKeys) {
      const participant = participantProjection(event.record, sessionKey);
      if (participant) {
        const recipients = authorizedRecipients(sessionKey, participant.canReceive);
        if (recipients.size > 0) {
          params.broadcastToConnIds("session.approval", participant.event, recipients, {
            participationApprovalRecipient: participant.canReceive,
          });
        }
      }
      const recipients = authorizedRecipients(sessionKey, canReceive);
      if (recipients.size === 0) {
        continue;
      }
      const common = {
        sessionKey,
        ...(sourceStreamKey ? { sourceSessionKey: sourceStreamKey } : {}),
        updatedAtMs: event.record.updatedAtMs,
      };
      let payload: SessionApprovalEvent;
      if (event.phase === "pending") {
        if (approval.status !== "pending") {
          continue;
        }
        payload = { ...common, phase: "pending", approval };
      } else {
        if (approval.status === "pending") {
          continue;
        }
        payload = { ...common, phase: "terminal", approval };
      }
      if (participationApprovalRecipient) {
        params.broadcastToConnIds("session.approval", payload, recipients, {
          participationApprovalRecipient: canReceive,
        });
      } else {
        params.broadcastToConnIds("session.approval", payload, recipients);
      }
    }
  };

  const prepareReplay = async (scope: ApprovalReplayScope): Promise<ApprovalReplaySnapshot> => {
    const { sessionKey, reviewerDeviceId } = scope;
    const snapshotAtMs = Date.now();
    const input = {
      audienceSessionKey: sessionKey,
      reviewerDeviceId,
      execApprovalSelection: scope.execApprovalSelection,
      limit: MAX_SESSION_APPROVAL_REPLAY + 1,
      nowMs: snapshotAtMs,
    };
    const readRevision = scope.revision;
    const prepared = await prepareOperatorApprovalReplay(input);
    if (prepared.outcome === "expired") {
      for (const record of prepared.records) {
        const reconciled = await params.reconcileTerminal?.(record);
        if (reconciled !== true) {
          publish({ phase: "terminal", record });
        }
      }
    }
    if (params.isCurrent?.() === false) {
      throw new Error("Approval replay runtime ended. Start a new request.");
    }
    const revision = prepared.outcome === "expired" ? scope.revision : readRevision;
    const records =
      prepared.outcome === "expired" ? await listPendingOperatorApprovals(input) : prepared.records;
    const storeIsCurrent = prepared.outcome === "pending" ? prepared.isCurrent : undefined;
    const isCurrent = () => revision === scope.revision && storeIsCurrent?.() !== false;
    const approvals: PendingApprovalSnapshot[] = [];
    const truncated = records.length > MAX_SESSION_APPROVAL_REPLAY;
    for (const record of records) {
      if (approvals.length === MAX_SESSION_APPROVAL_REPLAY) {
        break;
      }
      const approval = projectOperatorApprovalSnapshot(record, controlUiBasePath);
      if (approval?.status === "pending") {
        const sourceSessionKey = resolveApprovalSourceStreamKeyForRecord(record);
        approvals.push({
          ...approval,
          ...(sourceSessionKey ? { sourceSessionKey } : {}),
        });
      }
    }
    const replay: SessionApprovalReplay = {
      sessionKey,
      updatedAtMs: snapshotAtMs,
      approvals,
      truncated,
    };
    return { replay, records, isCurrent, reusable: storeIsCurrent !== undefined };
  };

  return {
    publish,
    replay: async (sessionKey, client) => {
      if (!canSubscribeOperatorApprovals(client)) {
        return {
          replay: {
            sessionKey,
            updatedAtMs: Date.now(),
            approvals: [],
            truncated: false,
          },
          isCurrent: () => true,
          release: () => {},
        };
      }
      const admin = client?.connect.scopes?.includes(ADMIN_SCOPE) === true;
      const deviceId = client?.connect.device?.id;
      const reviewerDeviceId = admin ? undefined : deviceId?.trim();
      const ordinaryReviewer = canReviewOperatorApproval(client);
      const include = admin || !ordinaryReviewer ? [] : listRemoteApprovalsOf(client).toSorted();
      const exclude: string[] = [];
      for (const id of [...(participationApprovals.get(sessionKey) ?? [])].toSorted()) {
        const record =
          params.getLiveManager?.("exec")?.getLiveSnapshot(id) ??
          params.getLiveManager?.("plugin")?.getLiveSnapshot(id);
        if (!record?.participation || record.resolvedAtMs !== undefined) {
          continue;
        }
        if (
          canObserveParticipationExecApproval(record, client) ||
          canResolveParticipationExecApproval(record, client) === true
        ) {
          include.push(id);
        } else {
          exclude.push(id);
        }
      }
      const execApprovalSelection: OperatorApprovalExecSelection | undefined = !ordinaryReviewer
        ? { include, exclude: [], ordinary: false }
        : include.length || exclude.length
          ? { include, exclude, ordinary: true }
          : undefined;
      const assertCurrent = () => {
        if (
          params.isCurrent?.() === false ||
          client?.invalidated ||
          (!admin && deviceId !== client?.connect.device?.id)
        ) {
          throw new Error("Approval replay connection or device changed. Start a new request.");
        }
      };
      assertCurrent();
      const key = JSON.stringify([sessionKey, reviewerDeviceId, execApprovalSelection]);
      let scope = replayScopes.get(key);
      if (!scope) {
        scope = {
          sessionKey,
          reviewerDeviceId,
          execApprovalSelection,
          references: 0,
          revision: 0,
        };
        replayScopes.set(key, scope);
      }
      const retained = scope;
      idleScopes.delete(key);
      retained.references += 1;
      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        retained.references -= 1;
        if (retained.references === 0) {
          if (retained.completed?.isCurrent()) {
            idleScopes.set(key, retained);
            if (idleScopes.size > MAX_IDLE_REPLAY_SCOPES) {
              const oldest = idleScopes.keys().next().value!;
              idleScopes.delete(oldest);
              replayScopes.delete(oldest);
            }
          } else {
            replayScopes.delete(key);
          }
        }
      };
      try {
        let prepared = retained.completed;
        if (!prepared?.isCurrent()) {
          retained.completed = undefined;
          let preparation = retained.preparation;
          if (!preparation) {
            preparation = prepareReplay(retained)
              .then((snapshot) => {
                if (
                  retained.preparation === preparation &&
                  snapshot.reusable &&
                  snapshot.isCurrent()
                ) {
                  retained.completed = snapshot;
                }
                return snapshot;
              })
              .finally(() => {
                if (retained.preparation === preparation) {
                  retained.preparation = undefined;
                }
              });
            retained.preparation = preparation;
          }
          prepared = await preparation;
        }
        assertCurrent();
        const recipients = new Map(
          prepared.records.map((record) => [record.id, approvalRecipient(record)]),
        );
        const approvals = prepared.replay.approvals
          .filter((approval) => recipients.get(approval.id)?.(client))
          .map((approval) => {
            const record = isParticipationApprovalKind(approval.presentation.kind)
              ? params.getLiveManager?.(approval.presentation.kind)?.getLiveSnapshot(approval.id)
              : undefined;
            const turnActor = participationApprovalTurnActor(record);
            const canDecide = canResolveParticipationExecApproval(record, client) === true;
            const current = supportsApprovalReviewEvidence(client?.connect.caps);
            const revealed = canDecide
              ? revealParticipationApprovalDetail(approval, record, current)
              : approval;
            return Object.assign(
              {},
              current ? revealed : approvalSnapshotForReleasedClient(revealed),
              turnActor ? { turnActor } : {},
              record?.participation ? { canDecide } : {},
            );
          });
        const participants = prepared.records.flatMap((record) => {
          const projection = participantProjection(record, sessionKey);
          return projection?.event.status === "pending" && projection.canReceive(client)
            ? [projection]
            : [];
        });
        return {
          replay: {
            ...prepared.replay,
            approvals,
            ...(participants.length
              ? { participantApprovals: participants.map(({ event }) => event) }
              : {}),
          },
          isCurrent: () => {
            assertCurrent();
            return (
              !released &&
              prepared.isCurrent() &&
              approvals.every((approval) => recipients.get(approval.id)?.(client)) &&
              participants.every(({ canReceive }) => canReceive(client))
            );
          },
          release,
        };
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
