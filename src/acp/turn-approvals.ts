import type {
  AcpRuntimeApprovalOutcome,
  AcpRuntimeApprovalRequest,
  AcpRuntimeTurnApprovals,
} from "@openclaw/acp-core/runtime/types";
import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import type { GatewayApprovalBroker } from "../agents/harness/gateway-approval-broker.js";
import { DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS } from "../infra/plugin-approvals.js";

const APPROVAL_TRANSPORT_SLACK_MS = 10_000;
const ACP_GRANT_SCOPE_ID = "acp-turn-approvals";
let permissionGrants:
  | typeof import("../agents/harness/native-hook-relay-permissions.js")
  | undefined;

export function forgetAcpTurnApprovalGrants(): void {
  permissionGrants?.forgetHostPermissionAllowAlways(ACP_GRANT_SCOPE_ID);
}

type AcpTurnApprovalsParams = {
  admittedRunContext: AdmittedRunContext;
  agentId: string;
  sessionKey: string;
  turnSource: {
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  isActive: () => boolean;
  chatGrants?: boolean;
};

type AcpTurnApprovalAttempt = {
  ownerPluginId: string;
  acpAgent: string;
  chatId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  beginWait: (deadlineAtMs: number) => { close: () => void } | undefined;
};

export type AcpTurnApprovalBinder = {
  bind: (attempt: AcpTurnApprovalAttempt) => AcpRuntimeTurnApprovals;
};

async function createBroker(
  params: AcpTurnApprovalsParams,
  ownerPluginId: string,
  assertActive: () => void,
): Promise<GatewayApprovalBroker> {
  const [{ createGatewayApprovalBroker }, callerContext] = await Promise.all([
    import("../agents/harness/gateway-approval-broker.js"),
    import("../agents/tools/gateway-caller-context.js"),
  ]);
  const callerIdentity = callerContext.createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: params.admittedRunContext,
    receiptAuthority: assertActive,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    turnSourceChannel: params.turnSource.channel,
    turnSourceTo: params.turnSource.to,
    turnSourceAccountId: params.turnSource.accountId,
    turnSourceThreadId: params.turnSource.threadId,
  });
  return createGatewayApprovalBroker({
    pluginId: ownerPluginId,
    assertActive,
    withCaller: async (run, signal) =>
      await callerContext.withGatewayToolCallerIdentity(
        callerIdentity && signal
          ? { ...callerIdentity, approvalSignals: [signal] }
          : callerIdentity,
        run,
      ),
  });
}

function toOutcome(
  canAllow: boolean,
  decision: string | null | undefined,
  terminalReason?: string | null,
): AcpRuntimeApprovalOutcome {
  if (decision === "allow-once" || decision === "allow-always") {
    return { decision: canAllow ? "allow" : "deny" };
  }
  if (decision === "deny") {
    return { decision: "deny" };
  }
  return { decision: null, reason: terminalReason === "no-route" ? "no-route" : "expired" };
}

export function createAcpTurnApprovals(params: AcpTurnApprovalsParams): AcpTurnApprovalBinder {
  return {
    bind: (attempt) => {
      const assertActive = () => {
        attempt.signal.throwIfAborted();
        attempt.assertCurrent();
        if (!params.isActive()) {
          throw new Error("The agent run ended. Start a new turn to retry.");
        }
      };
      let broker: Promise<GatewayApprovalBroker> | undefined;
      const grantScope = (request: AcpRuntimeApprovalRequest) => [
        "acp",
        attempt.ownerPluginId,
        params.agentId,
        attempt.acpAgent,
        params.sessionKey,
        attempt.chatId,
        request.toolName,
      ];
      return {
        request: async (request: AcpRuntimeApprovalRequest): Promise<AcpRuntimeApprovalOutcome> => {
          const signal = AbortSignal.any([attempt.signal, request.signal]);
          const grants = (permissionGrants ??=
            await import("../agents/harness/native-hook-relay-permissions.js"));
          assertActive();
          signal.throwIfAborted();
          const canRemember = params.chatGrants !== false && request.canAllow && !request.warning;
          if (canRemember && grants.hasHostPermissionAllowAlways(grantScope(request))) {
            return { decision: "allow" };
          }
          const settle = (
            decision: string | null | undefined,
            terminalReason?: string | null,
          ): AcpRuntimeApprovalOutcome => {
            if (decision === "allow-always" && canRemember) {
              grants.rememberHostPermissionAllowAlways({
                scopeId: ACP_GRANT_SCOPE_ID,
                scope: grantScope(request),
              });
            }
            return toOutcome(request.canAllow, decision, terminalReason);
          };
          let wait = attempt.beginWait(
            Date.now() + DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + APPROVAL_TRANSPORT_SLACK_MS,
          );
          try {
            broker ??= createBroker(params, attempt.ownerPluginId, assertActive);
            const gateway = await broker;
            const requested = await gateway.requestApproval({
              title: request.title,
              description: request.warning
                ? `${request.warning}\n\n${request.description}`
                : canRemember
                  ? `Always allow approves later "${request.toolName}" requests from this agent in this chat only, for up to 30 minutes or until the chat resets or the Gateway restarts.\n\n${request.description}`
                  : request.description,
              ...(request.detail !== undefined ? { detail: request.detail } : {}),
              severity: "warning",
              toolName: request.toolName,
              ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
              allowedDecisions: canRemember
                ? ["allow-once", "allow-always", "deny"]
                : request.canAllow
                  ? ["allow-once", "deny"]
                  : ["deny"],
              timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
              transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + APPROVAL_TRANSPORT_SLACK_MS,
              signal,
            });
            if (requested && Object.hasOwn(requested, "decision")) {
              return requested.decision === null
                ? { decision: null, reason: "no-route" }
                : settle(requested.decision);
            }
            if (!requested?.id) {
              return { decision: null, reason: "unavailable" };
            }
            if (requested.expiresAtMs !== undefined) {
              wait?.close();
              wait = attempt.beginWait(requested.expiresAtMs);
            }
            const result = await gateway.waitForApproval({
              approvalId: requested.id,
              timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
              transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + APPROVAL_TRANSPORT_SLACK_MS,
              signal,
            });
            assertActive();
            signal.throwIfAborted();
            if (!result) {
              return { decision: null, reason: "unavailable" };
            }
            return settle(result.decision, result.terminalReason);
          } catch {
            return signal.aborted || !params.isActive()
              ? { decision: null, reason: "cancelled" }
              : { decision: null, reason: "unavailable" };
          } finally {
            wait?.close();
          }
        },
      };
    },
  };
}
