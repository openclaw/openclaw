import { randomUUID } from "node:crypto";
import {
  normalizeNullableString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validatePluginApprovalRequestParams,
  validatePluginApprovalResolveParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { sanitizeApprovalScope } from "../../infra/approval-scope.js";
import type { ExecApprovalForwarder } from "../../infra/exec-approval-forwarder.js";
import {
  exceedsApprovalTextLimit,
  sanitizeExecApprovalDisplayText,
  sanitizeExecApprovalWarningText,
} from "../../infra/exec-approval-text-sanitize.js";
import { takeMcpToolApprovalBinding } from "../../infra/mcp-tool-approval-binding.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "../../infra/plugin-approval-canonical-decisions.js";
import type {
  PluginApprovalRequestPayload,
  PluginApprovalResolved,
} from "../../infra/plugin-approvals.js";
import {
  PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH,
  PLUGIN_APPROVAL_TITLE_MAX_LENGTH,
  resolvePluginApprovalTimeoutMs,
  truncatePluginApprovalDetail,
} from "../../infra/plugin-approvals.js";
import type { ExecApprovalManager } from "../exec-approval-manager.js";
import { requestParticipantToolAccess } from "../participant-access-approval.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import { approvalReaderSessionPolicy } from "./approval-record-lookup.js";
import {
  captureApprovalWorkerOwner,
  registerPendingApprovalRecord,
} from "./approval-registration.js";
import {
  captureApprovalAuditBinding,
  createApprovalRequestAuthority,
} from "./approval-request-authority.js";
import { handlePendingApprovalRequestWithDelivery } from "./approval-request-delivery.js";
import {
  bindApprovalRequesterMetadata,
  bindApprovalReviewerDeviceIds,
  handleApprovalResolve,
  handleApprovalWaitDecision,
  listVisiblePendingApprovalRequests,
  resolveApprovalDecisionParams,
} from "./approval-shared.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

type PluginApprovalIosPushDelivery = NonNullable<
  GatewayRequestContext["pluginApprovalIosPushDelivery"]
> & {
  handleResolved?: (resolved: PluginApprovalResolved) => Promise<void>;
};

export function createPluginApprovalHandlers(
  manager: ExecApprovalManager<PluginApprovalRequestPayload>,
  opts?: { forwarder?: ExecApprovalForwarder; iosPushDelivery?: PluginApprovalIosPushDelivery },
): GatewayRequestHandlers {
  return {
    "plugin.approval.list": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { respond, client, context } = options;
      const approvals = await listVisiblePendingApprovalRequests({
        authority,
        manager,
        client,
        approvalKind: "plugin",
        ...approvalReaderSessionPolicy(client, context.getRuntimeConfig),
      });
      authority.assertCurrent();
      respond(true, approvals, undefined);
    },
    "plugin.approval.request": defineValidatedGatewayHandler(
      "plugin.approval.request",
      validatePluginApprovalRequestParams,
      async ({ params, client, respond, context }) => {
        const reject = (message: string) =>
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
        const p = params;
        const hostApprovalOwnerId = normalizeOptionalString(
          client?.internal?.pluginApprovalRequestOwnerId,
        );
        const claimedPluginId = normalizeOptionalString(p.pluginId);
        if (hostApprovalOwnerId && claimedPluginId && claimedPluginId !== hostApprovalOwnerId) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "plugin approval owner does not match host"),
          );
          return;
        }
        const twoPhase = p.twoPhase === true;
        const timeoutMs = resolvePluginApprovalTimeoutMs(p.timeoutMs);
        const trustedAgentRuntime = client?.internal?.agentRuntimeIdentity;

        if (
          trustedAgentRuntime &&
          context.validateAgentRuntimeApprovalAuthority?.(trustedAgentRuntime) !== true
        ) {
          reject("The approval run ended. Start a new turn to request approval again.");
          return;
        }

        if (
          trustedAgentRuntime &&
          !trustedAgentRuntime.approvalOwnerPluginId &&
          !hostApprovalOwnerId &&
          (await requestParticipantToolAccess({
            manager,
            runtime: trustedAgentRuntime,
            toolName: p.toolName,
            toolCallId: p.toolCallId,
            detail: p.detail,
            timeoutMs,
            client,
            context,
            respond,
          }))
        ) {
          return;
        }
        const workerOwner = captureApprovalWorkerOwner(trustedAgentRuntime);
        const bindAudit = captureApprovalAuditBinding(trustedAgentRuntime);
        if (trustedAgentRuntime && !trustedAgentRuntime.approvalOwnerPluginId) {
          reject("signed plugin approval owner is unavailable");
          return;
        }

        if (p.policySubject && !trustedAgentRuntime) {
          reject("plugin approval policy subject requires agent runtime authority");
          return;
        }

        const rawSessionKey = normalizeOptionalString(
          trustedAgentRuntime?.sessionKey ?? p.sessionKey,
        );
        const sessionOwner = rawSessionKey
          ? resolveRequestedSessionAgentId(
              context.getRuntimeConfig(),
              rawSessionKey,
              normalizeOptionalString(trustedAgentRuntime?.agentId ?? p.agentId),
            )
          : undefined;
        if (sessionOwner && !sessionOwner.ok) {
          respond(false, undefined, sessionOwner.error);
          return;
        }
        const sessionKey =
          rawSessionKey && sessionOwner?.ok
            ? resolveStoredSessionKeyForAgentStore({
                cfg: context.getRuntimeConfig(),
                agentId: sessionOwner.agentId,
                sessionKey: rawSessionKey,
              })
            : null;

        // Sanitize once at the creation boundary, like exec command text: the
        // raw record otherwise reaches channel messages, iOS push, and the web
        // modal unescaped (bidi/invisible spoofing). Escaping expands invisible
        // chars to \u{...}, so re-check the protocol caps: a spoof-heavy title
        // must fail loud here, not as a misleading registration throw later.
        const sanitizedTitle = sanitizeExecApprovalDisplayText(p.title);
        const sanitizedDescription = sanitizeExecApprovalWarningText(p.description);
        if (
          exceedsApprovalTextLimit(sanitizedTitle, PLUGIN_APPROVAL_TITLE_MAX_LENGTH) ||
          exceedsApprovalTextLimit(sanitizedDescription, PLUGIN_APPROVAL_DESCRIPTION_MAX_LENGTH)
        ) {
          reject("approval title or description exceeds the display limit after sanitization");
          return;
        }
        const rawDetail = normalizeNullableString(p.detail);
        // Untrusted display metadata gets the same escape as title/description:
        // pluginId/toolName/agentId are interpolated into channel approval text.
        // Host-minted runtime identity values stay authoritative and unescaped.
        const sanitizeMeta = (value?: string | null): string | null => {
          const normalized = normalizeNullableString(value);
          return normalized === null ? null : sanitizeExecApprovalDisplayText(normalized);
        };
        const turnSource = trustedAgentRuntime ?? p;
        const request: PluginApprovalRequestPayload = {
          pluginId:
            trustedAgentRuntime?.approvalOwnerPluginId ??
            hostApprovalOwnerId ??
            sanitizeMeta(p.pluginId),
          title: sanitizedTitle,
          description: sanitizedDescription,
          scope: p.scope ? sanitizeApprovalScope(p.scope) : null,
          detail:
            rawDetail === null
              ? null
              : truncatePluginApprovalDetail(sanitizeExecApprovalWarningText(rawDetail)),
          severity: (p.severity as PluginApprovalRequestPayload["severity"]) ?? null,
          toolName: sanitizeMeta(p.toolName),
          toolCallId: p.toolCallId ?? null,
          ...(trustedAgentRuntime && p.policySubject
            ? { policySubject: { ...p.policySubject } }
            : {}),
          ...(trustedAgentRuntime && p.mcpTool ? { mcpTool: { ...p.mcpTool } } : {}),
          ...(p.allowedDecisions
            ? {
                allowedDecisions: resolveCanonicalPluginApprovalRequestAllowedDecisions({
                  allowedDecisions: p.allowedDecisions,
                }),
              }
            : {}),
          agentId:
            trustedAgentRuntime?.agentId ??
            (sessionOwner?.ok ? sessionOwner.agentId : sanitizeMeta(p.agentId)),
          sessionKey,
          runId: trustedAgentRuntime?.operationalRunInstance.runId ?? null,
          turnSourceChannel: normalizeNullableString(turnSource.turnSourceChannel),
          turnSourceTo: normalizeNullableString(turnSource.turnSourceTo),
          turnSourceAccountId: normalizeNullableString(turnSource.turnSourceAccountId),
          turnSourceThreadId: turnSource.turnSourceThreadId ?? null,
        };
        if (request.mcpTool && request.agentId === "default") {
          request.allowedDecisions = resolveCanonicalPluginApprovalRequestAllowedDecisions(
            request,
          ).filter((decision) => decision !== "allow-always");
        }

        // Always server-generate the ID — never accept plugin-provided IDs.
        // Kind-prefix so /approve routing can distinguish plugin vs exec IDs deterministically.
        const record = manager.create(request, timeoutMs, `plugin:${randomUUID()}`);
        record.pluginReviewEvidence = p.reviewEvidence;
        if (trustedAgentRuntime) {
          record.agentRuntimeDelegatedAuthority = trustedAgentRuntime.delegatedAuthority;
          bindAudit?.(record, {
            kind: "plugin",
            pluginId: request.pluginId,
            toolName: request.toolName,
            toolCallId: request.toolCallId,
          });
          if (request.mcpTool && request.toolCallId) {
            record.mcpToolApprovalActive = takeMcpToolApprovalBinding({
              authority: trustedAgentRuntime.delegatedAuthority,
              agentId: trustedAgentRuntime.agentId,
              toolCallId: request.toolCallId,
              ...request.mcpTool,
            });
          }
        }
        if (
          trustedAgentRuntime?.executionIdentity &&
          request.runId === trustedAgentRuntime.executionIdentity.runId
        ) {
          record.executionIdentityToken = trustedAgentRuntime.executionIdentity;
        }
        bindApprovalRequesterMetadata({ record, client });
        if (client?.internal?.approvalRuntime === true || hostApprovalOwnerId) {
          bindApprovalReviewerDeviceIds({
            record,
            deviceIds: p.approvalReviewerDeviceIds,
          });
        }

        const registration = await registerPendingApprovalRecord({
          manager,
          record,
          timeoutMs,
          respond,
          context,
          workerOwner,
        });
        if (!registration) {
          return;
        }

        await handlePendingApprovalRequestWithDelivery({
          approvalKind: "plugin",
          manager,
          record,
          respond,
          context,
          clientConnId: client?.connId,
          twoPhase,
          forwardRequest: opts?.forwarder?.handlePluginApprovalRequested?.bind(opts.forwarder),
          getIosPushDelivery: () => opts?.iosPushDelivery,
          source: "rpc",
        });
      },
    ),

    "plugin.approval.waitDecision": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { params, respond, client, context } = options;
      await handleApprovalWaitDecision({
        authority,
        manager,
        inputId: params.id,
        client,
        ...approvalReaderSessionPolicy(client, context.getRuntimeConfig),
        respond,
      });
    },

    "plugin.approval.resolve": async (options) => {
      using authority = createApprovalRequestAuthority(options);
      const { params, respond, client, context } = options;
      const resolveParams = resolveApprovalDecisionParams({
        rawParams: params,
        validate: validatePluginApprovalResolveParams,
        methodName: "plugin.approval.resolve",
        respond,
      });
      if (!resolveParams) {
        return;
      }
      const { inputId, decision, reviewer } = resolveParams;
      await handleApprovalResolve({
        approvalKind: "plugin",
        authority,
        manager,
        inputId,
        decision,
        respond,
        context,
        client,
        reviewer,
        exposeAmbiguousPrefixError: false,
        validateDecision: (snapshot) =>
          resolveCanonicalPluginApprovalRequestAllowedDecisions(snapshot.request).includes(decision)
            ? null
            : {
                message: `${decision} is unavailable for this plugin approval`,
                details: {
                  allowedDecisions: resolveCanonicalPluginApprovalRequestAllowedDecisions(
                    snapshot.request,
                  ),
                },
              },
        forwardResolved: (resolvedEvent) =>
          opts?.forwarder?.handlePluginApprovalResolved?.(resolvedEvent),
        forwardResolvedErrorLabel: "plugin approvals: forward resolve failed",
        extraResolvedHandlers: opts?.iosPushDelivery?.handleResolved
          ? [
              {
                run: (resolvedEvent) => opts.iosPushDelivery!.handleResolved!(resolvedEvent),
                errorLabel: "plugin approvals: iOS push resolve failed",
              },
            ]
          : undefined,
      });
    },
  };
}
