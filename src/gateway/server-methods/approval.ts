import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  isWellFormedApprovalId,
  type ApprovalDecision,
  type ApprovalHistoryResult,
  type ApprovalSnapshot,
  validateApprovalGetParams,
  validateApprovalHistoryParams,
  validateApprovalResolveParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ExecApprovalForwarder } from "../../infra/exec-approval-forwarder.js";
import {
  loginAuthorizationError,
  hasCompleteLoginReview,
} from "../../infra/exec-approvals-core.js";
import type {
  ExecApprovalDecision,
  ExecApprovalRequestPayload,
} from "../../infra/exec-approvals.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import type { SystemAgentApprovalRequestPayload } from "../../infra/system-agent-approvals.js";
import type { OpenClawStateDatabaseOptions } from "../../state/openclaw-state-db.js";
import { prepareApprovalChannelCustody } from "../approval-channel-custody.js";
import { normalizeControlUiBasePath } from "../control-ui-shared.js";
import type { ExecApprovalManager, ExecApprovalRecord } from "../exec-approval-manager.js";
import {
  approvalSnapshotForReleasedClient,
  revealParticipationApprovalDetail,
  supportsApprovalReviewEvidence,
} from "../exec-approval-participation-detail.js";
import { canResolveParticipationExecApproval } from "../exec-approval-participation.js";
import { projectOperatorApprovalSnapshot } from "../operator-approval-snapshot.js";
import {
  listTerminalOperatorApprovals,
  OperatorApprovalHistoryCursorError,
  type OperatorApprovalRecord,
  type OperatorApprovalResolver,
} from "../operator-approval-store.js";
import type { OperatorApprovalStoreGuard } from "../operator-approval-store.types.js";
import {
  publishAppliedApprovalResolution,
  type ExecApprovalIosPushDelivery,
  type PluginApprovalIosPushDelivery,
} from "./approval-publication.js";
import {
  prepareApprovalSessionAccess,
  readOperatorApprovalRequestSource,
} from "./approval-record-lookup.js";
import { approvalReviewer, createApprovalRequestAuthority } from "./approval-request-authority.js";
import { respondApprovalStorageUnavailable } from "./approval-shared.js";
import { loadVisibleApproval } from "./approval-visible-record.js";
import { respondError } from "./response.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

type CreateApprovalHandlersParams = {
  execApprovalManager: ExecApprovalManager;
  pluginApprovalManager: ExecApprovalManager<PluginApprovalRequestPayload>;
  systemAgentApprovalManager?: ExecApprovalManager<SystemAgentApprovalRequestPayload>;
  forwarder?: ExecApprovalForwarder;
  iosPushDelivery?: ExecApprovalIosPushDelivery;
  pluginIosPushDelivery?: PluginApprovalIosPushDelivery;
  databaseOptions?: OpenClawStateDatabaseOptions;
};

function buildApprovalSnapshot(
  record: OperatorApprovalRecord,
  controlUiBasePath: string,
): ApprovalSnapshot | null {
  const snapshot = projectOperatorApprovalSnapshot(record, controlUiBasePath);
  if (!snapshot || snapshot.status === "pending") {
    return snapshot;
  }
  return {
    ...snapshot,
    source: {
      ...(record.source.agentId ? { agentId: record.source.agentId } : {}),
      ...(record.source.sessionKey ? { sessionKey: record.source.sessionKey } : {}),
    },
    ...(record.resolver
      ? {
          resolver: {
            kind: record.resolver.kind,
            ...(record.resolver.id ? { id: record.resolver.id } : {}),
          },
        }
      : {}),
  };
}

function resolveApprovalResolver(client: GatewayClient | null): OperatorApprovalResolver {
  const deviceId = normalizeOptionalString(client?.connect?.device?.id);
  if (deviceId) {
    return { kind: "device", id: deviceId };
  }
  const clientId = normalizeOptionalString(client?.connect?.client?.id);
  return { kind: "runtime", id: clientId ?? null };
}

function resolveLegacyApprovalLabel(client: GatewayClient | null): string | null {
  return (
    normalizeOptionalString(client?.connect?.client?.displayName) ??
    normalizeOptionalString(client?.connect?.client?.id) ??
    null
  );
}

function respondApprovalNotFound(respond: RespondFn): void {
  respondError(respond, ErrorCodes.INVALID_REQUEST, "approval not found", {
    details: { reason: ErrorCodes.APPROVAL_NOT_FOUND },
  });
}

function readExactApprovalId(params: unknown): string | null {
  if (!isRecord(params) || typeof params.id !== "string") {
    return null;
  }
  const id = params.id;
  return isWellFormedApprovalId(id) ? id : null;
}

type ApplyApprovalDecisionResult<TPayload> =
  | {
      ok: true;
      applied: boolean;
      record: OperatorApprovalRecord;
      liveRecord?: ExecApprovalRecord<TPayload>;
    }
  | { ok: false };

type ApprovalPayload =
  | ExecApprovalRequestPayload
  | PluginApprovalRequestPayload
  | SystemAgentApprovalRequestPayload;

async function applyApprovalDecision<TPayload>(params: {
  manager: Pick<
    ExecApprovalManager<TPayload>,
    "forceDenyDetailed" | "resolveDetailed" | "getLiveSnapshot"
  >;
  id: string;
  decision: ApprovalDecision | null;
  forceMalformedDeny: boolean;
  resolver: OperatorApprovalResolver;
  localResolvedBy: string | null;
  operatorReview: { reviewerId?: string };
  grantExpiresAtMs?: number;
  guard: OperatorApprovalStoreGuard;
}): Promise<ApplyApprovalDecisionResult<TPayload>> {
  const result = params.forceMalformedDeny
    ? await params.manager.forceDenyDetailed(
        params.id,
        "malformed-verdict",
        params.resolver,
        "denied",
        undefined,
        false,
        params.localResolvedBy,
        undefined,
        params.guard,
      )
    : await params.manager.resolveDetailed(
        params.id,
        params.decision as ExecApprovalDecision,
        params.resolver,
        params.localResolvedBy,
        "operator",
        {
          guard: params.guard,
          operatorReview: params.operatorReview,
          ...(params.grantExpiresAtMs !== undefined
            ? { grantExpiresAtMs: params.grantExpiresAtMs }
            : {}),
        },
      );
  if (result.outcome === "decision-not-allowed") {
    return applyApprovalDecision({ ...params, forceMalformedDeny: true });
  }
  if (result.outcome === "not-found" || result.outcome === "corrupt") {
    return { ok: false };
  }
  const applied = result.outcome === "resolved" || result.outcome === "denied";
  return {
    ok: true,
    applied,
    record: result.record,
    liveRecord: applied
      ? (result.liveRecord ?? params.manager.getLiveSnapshot(params.id) ?? undefined)
      : result.liveRecord,
  };
}

export function createApprovalHandlers(
  params: CreateApprovalHandlersParams,
): GatewayRequestHandlers {
  return {
    "approval.history": async (options) => {
      const { params: rawParams, respond, client, context } = options;
      using authority = createApprovalRequestAuthority(options);
      if (!validateApprovalHistoryParams(rawParams)) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid approval.history params");
        return;
      }
      if (!authority.isCurrent()) {
        respondApprovalNotFound(respond);
        return;
      }
      let history: Awaited<ReturnType<typeof listTerminalOperatorApprovals>>;
      try {
        history = await listTerminalOperatorApprovals({
          cursor: rawParams.cursor,
          limit: rawParams.limit,
          kind: rawParams.kind,
          databaseOptions: params.databaseOptions,
          guard: authority.guard,
        });
      } catch (error) {
        if (!authority.isCurrent()) {
          respondApprovalNotFound(respond);
          return;
        }
        if (error instanceof OperatorApprovalHistoryCursorError) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid approval.history cursor");
          return;
        }
        respondApprovalStorageUnavailable({ context, respond, operation: "history", error });
        return;
      }
      if (!authority.isCurrent()) {
        respondApprovalNotFound(respond);
        return;
      }
      using sessionAccess = await prepareApprovalSessionAccess({
        client,
        getCfg: context.getRuntimeConfig,
        sources: history.records.map(readOperatorApprovalRequestSource),
      });
      authority.assertCurrent();
      const cfg = context.getRuntimeConfig();
      const controlUiBasePath = normalizeControlUiBasePath(cfg.gateway?.controlUi?.basePath);
      const items = history.records.flatMap((record) => {
        if (!sessionAccess.canAccess(readOperatorApprovalRequestSource(record))) {
          return [];
        }
        const snapshot = buildApprovalSnapshot(record, controlUiBasePath);
        return snapshot && snapshot.status !== "pending" ? [snapshot] : [];
      });
      const current = supportsApprovalReviewEvidence(client?.connect.caps);
      const result: ApprovalHistoryResult = {
        items: current ? items : items.map(approvalSnapshotForReleasedClient),
        ...(history.nextCursor ? { nextCursor: history.nextCursor } : {}),
      };
      respond(true, result, undefined);
    },

    "approval.get": async (options) => {
      const { params: rawParams, respond, client, context } = options;
      using authority = createApprovalRequestAuthority(options);
      if (!validateApprovalGetParams(rawParams)) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid approval.get params");
        return;
      }
      const id = readExactApprovalId(rawParams);
      let record: OperatorApprovalRecord | null;
      try {
        using prepared = id
          ? await loadVisibleApproval({
              ...params,
              id,
              authority,
              client,
              getCfg: () => context.getRuntimeConfig(),
            })
          : null;
        record = prepared?.readCurrent() ?? null;
      } catch (error) {
        if (!authority.isCurrent()) {
          respondApprovalNotFound(respond);
          return;
        }
        respondApprovalStorageUnavailable({ context, respond, operation: "lookup", error });
        return;
      }
      const controlUiBasePath = normalizeControlUiBasePath(
        context.getRuntimeConfig()?.gateway?.controlUi?.basePath,
      );
      const snapshot = record ? buildApprovalSnapshot(record, controlUiBasePath) : null;
      if (!snapshot) {
        respondApprovalNotFound(respond);
        return;
      }
      const live = params.pluginApprovalManager.getLiveSnapshot(snapshot.id);
      const creator = canResolveParticipationExecApproval(live, client);
      const includeParticipation = rawParams.includeParticipation === true;
      const revealed =
        creator === true
          ? revealParticipationApprovalDetail(snapshot, live, includeParticipation)
          : snapshot;
      const approval = includeParticipation
        ? revealed
        : approvalSnapshotForReleasedClient(revealed);
      let reviewEvidence: string | undefined;
      let terminalInput = false;
      if (rawParams.includeReviewEvidence && creator !== false && approval.status === "pending") {
        if (approval.presentation.kind === "plugin") {
          reviewEvidence = live?.pluginReviewEvidence;
        } else if (approval.presentation.kind === "exec") {
          const exec = params.execApprovalManager.getLiveSnapshot(approval.id);
          if (
            exec &&
            exec.expiresAtMs === approval.expiresAtMs &&
            hasCompleteLoginReview({ ...exec.request, expiresAtMs: exec.expiresAtMs })
          ) {
            reviewEvidence = exec.request.cwd ?? undefined;
            terminalInput = exec.request.loginInput === "terminal";
          }
        }
      }
      respond(
        true,
        {
          approval,
          ...(reviewEvidence !== undefined ? { reviewEvidence } : {}),
          ...(terminalInput ? { loginInput: "terminal" } : {}),
          ...(includeParticipation &&
          live?.participation?.creatorOnly &&
          approval.status === "pending"
            ? { canDecide: creator === true }
            : {}),
        },
        undefined,
      );
    },

    "approval.resolve": async (options) => {
      const { params: rawParams, respond, client, context } = options;
      using authority = createApprovalRequestAuthority(options);
      const validParams = validateApprovalResolveParams(rawParams);
      const resolveParams = validParams ? rawParams : null;
      const hasReviewer = isRecord(rawParams) && "reviewer" in rawParams;
      if (hasReviewer && !resolveParams?.reviewer) {
        respondApprovalNotFound(respond);
        return;
      }
      const id = readExactApprovalId(rawParams);
      let record: OperatorApprovalRecord | null;
      let prepared: Awaited<ReturnType<typeof loadVisibleApproval>>;
      try {
        prepared = id
          ? await loadVisibleApproval({
              ...params,
              id,
              authority,
              client,
              getCfg: () => context.getRuntimeConfig(),
              allowApprovalRuntime: true,
              allowTransportRef: true,
            })
          : null;
        record = prepared?.readCurrent() ?? null;
      } catch (error) {
        if (!authority.isCurrent()) {
          respondApprovalNotFound(respond);
          return;
        }
        respondApprovalStorageUnavailable({ context, respond, operation: "lookup", error });
        return;
      }
      using retainedApproval = prepared;
      if (!id || !record || !retainedApproval) {
        respondApprovalNotFound(respond);
        return;
      }
      const { guard: approvalGuard, readCurrent } = retainedApproval;
      const liveRecord =
        record.kind === "exec"
          ? params.execApprovalManager.getLiveSnapshot(record.id)
          : record.kind === "plugin"
            ? params.pluginApprovalManager.getLiveSnapshot(record.id)
            : params.systemAgentApprovalManager?.getLiveSnapshot(record.id);
      using custody = resolveParams?.reviewer
        ? prepareApprovalChannelCustody({
            cfg: context.getRuntimeConfig(),
            getCfg: context.getRuntimeConfig,
            assertCurrent: () => approvalGuard.assertCurrent(),
            approvalKind: record.kind,
            reviewer: resolveParams.reviewer,
          })
        : null;
      try {
        if (
          resolveParams?.reviewer &&
          (!custody || !liveRecord || !(await custody.authorizes(liveRecord)))
        ) {
          respondApprovalNotFound(respond);
          return;
        }
      } catch (error) {
        if (!authority.isCurrent()) {
          respondApprovalNotFound(respond);
        } else {
          respondApprovalStorageUnavailable({ context, respond, operation: "lookup", error });
        }
        return;
      }
      if (record.status !== "pending") {
        const controlUiBasePath = normalizeControlUiBasePath(
          context.getRuntimeConfig()?.gateway?.controlUi?.basePath,
        );
        const approval = buildApprovalSnapshot(record, controlUiBasePath);
        if (!approval || approval.status === "pending") {
          respondApprovalNotFound(respond);
          return;
        }
        respond(
          true,
          {
            applied: false,
            approval: supportsApprovalReviewEvidence(client?.connect.caps)
              ? approval
              : approvalSnapshotForReleasedClient(approval),
          },
          undefined,
        );
        return;
      }
      const resolver = custody
        ? ({ kind: "channel", id: custody.resolverId } as const)
        : resolveApprovalResolver(client);
      const localResolvedBy = resolveLegacyApprovalLabel(client);
      const requestedDecision = resolveParams?.decision ?? null;
      const execRequest =
        record.kind === "exec" && requestedDecision && requestedDecision !== "deny"
          ? params.execApprovalManager.getLiveSnapshot(record.id)?.request
          : undefined;
      if (
        (resolveParams?.loginGrant && !execRequest?.loginOperation) ||
        (execRequest?.loginOperation && (resolveParams?.kind !== "exec" || record.id !== id))
      ) {
        respondApprovalNotFound(respond);
        return;
      }
      if (execRequest?.loginOperation && requestedDecision) {
        const message = loginAuthorizationError(
          execRequest,
          requestedDecision,
          resolveParams?.loginGrant,
          client?.internal?.approvalRuntime !== true ||
            (Boolean(custody) && !client.internal.agentRuntimeIdentity),
        );
        if (message) {
          respond(false, undefined, { code: ErrorCodes.INVALID_REQUEST, message });
          return;
        }
      }
      const decisionAllowed =
        requestedDecision === "deny" ||
        (requestedDecision !== null &&
          (record.presentation.allowedDecisions as readonly ApprovalDecision[]).includes(
            requestedDecision,
          ));
      const kindMatches = resolveParams?.kind === record.presentation.kind;
      const forceMalformedDeny = !validParams || !kindMatches || !decisionAllowed;
      const assertCurrent = () => {
        approvalGuard.assertCurrent();
        if (
          (approvalGuard.family === "native-compatibility" && !readCurrent()) ||
          (resolveParams?.reviewer && (!liveRecord || !custody?.isCurrent(liveRecord)))
        ) {
          throw new Error("The approval record changed. Look up the approval again.");
        }
      };
      let resolution: ApplyApprovalDecisionResult<ApprovalPayload>;
      try {
        resolution = await applyApprovalDecision<ApprovalPayload>({
          id: record.id,
          decision: requestedDecision,
          forceMalformedDeny,
          resolver,
          localResolvedBy,
          operatorReview: approvalReviewer(client, Boolean(custody)),
          guard: { family: approvalGuard.family, assertCurrent },
          manager:
            record.kind === "exec"
              ? params.execApprovalManager
              : record.kind === "plugin"
                ? params.pluginApprovalManager
                : params.systemAgentApprovalManager!,
          ...(record.kind === "exec" &&
          requestedDecision === "allow-always" &&
          typeof resolveParams?.grantExpiresInDays === "number"
            ? {
                grantExpiresAtMs:
                  Date.now() + Math.floor(resolveParams.grantExpiresInDays) * 86_400_000,
              }
            : {}),
        });
      } catch (error) {
        if (!readCurrent()) {
          respondApprovalNotFound(respond);
          return;
        }
        respondApprovalStorageUnavailable({ context, respond, operation: "resolve", error });
        return;
      }
      if (!authority.isCurrent() || !resolution.ok) {
        respondApprovalNotFound(respond);
        return;
      }
      const terminalRecord = resolution.record;
      if (terminalRecord.status === "pending") {
        respondApprovalNotFound(respond);
        return;
      }
      const controlUiBasePath = normalizeControlUiBasePath(
        context.getRuntimeConfig()?.gateway?.controlUi?.basePath,
      );
      const approval = buildApprovalSnapshot(terminalRecord, controlUiBasePath);
      if (!approval) {
        respondApprovalNotFound(respond);
        return;
      }
      respond(
        true,
        {
          applied: resolution.applied,
          approval: supportsApprovalReviewEvidence(client?.connect.caps)
            ? approval
            : approvalSnapshotForReleasedClient(approval),
        },
        undefined,
      );
      if (resolution.applied && resolution.liveRecord) {
        void publishAppliedApprovalResolution({
          ...params,
          record: terminalRecord,
          liveRecord: resolution.liveRecord,
          context,
        }).catch((error: unknown) => {
          context.logGateway?.error?.(
            `${terminalRecord.kind} approvals: unified resolve publication failed: ${String(error)}`,
          );
        });
      }
    },
  };
}
