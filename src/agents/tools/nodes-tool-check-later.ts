import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import {
  assertSessionEventSettingsCurrent,
  captureSessionEventTargetForHost,
  prepareSessionEventTargetForHost,
} from "../../auto-reply/reply/session-event-target.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import type { QuestionClientAuthorization } from "../../gateway/question-session-access.types.js";
import {
  captureOperatorToolGatewayRequestContinuationContext,
  getInProcessGatewayRequestContext,
} from "../../gateway/server-plugin-in-process-dispatch.js";
import { canApproveSessionRequest } from "../../gateway/session-communication-approval.js";
import {
  captureExecRequestOwners,
  execRequestAbortSignal,
  withExecRequestTurn,
} from "../../infra/exec-request-context.js";
import { isDashboardSessionKey } from "../../sessions/session-key-utils.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { sleep } from "../../utils/sleep.js";
import { assertAdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { registerActiveEmbeddedRunHumanInputWait } from "../embedded-agent-runner/run-state.js";
import { jsonResult, ToolAuthorizationError, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";

const MAX_CHECK_MS = 60 * 60 * 1000;
const MAX_APPROVAL_MS = 15 * 60 * 1000;

function formatNodeCheck(node: string, command: string, result?: Record<string, unknown>): string {
  if (result?.nodeId !== node || typeof result.connected !== "boolean") {
    return "Node check unavailable.";
  }
  if (!result.connected) {
    return `Node ${node} is disconnected.`;
  }
  const present = Array.isArray(result.commands) && result.commands.includes(command);
  return `Node ${node} is connected and ${present ? "advertises" : "does not advertise"} ${command}.`;
}

export async function scheduleNodeCheck(
  options:
    | { runId?: string; sessionId?: string; agentSessionKey?: string; agentId?: string }
    | undefined,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const { node, invokeCommand: command, delayMs, timeoutMs } = args;
  if (
    Object.keys(args).some(
      (key) => !["action", "node", "invokeCommand", "delayMs", "timeoutMs"].includes(key),
    ) ||
    typeof node !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(node) ||
    typeof command !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,128}$/.test(command) ||
    typeof delayMs !== "number" ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < 1 ||
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= delayMs ||
    timeoutMs > MAX_CHECK_MS
  ) {
    throw new ToolInputError(
      "Use an exact device ID, a command name, and positive delayMs and timeoutMs with delayMs < timeoutMs (one hour maximum).",
    );
  }
  const caller = getGatewayToolCallerIdentity();
  const source = caller?.operatorAuthority;
  const { sessionId, runId } = options ?? {};
  const context = getInProcessGatewayRequestContext(caller?.gatewayContextResolver);
  const manager = context?.questionManager;
  const config = getRuntimeConfigSnapshot();
  const owners = captureExecRequestOwners({ runId, sessionId });
  if (
    !caller ||
    !source ||
    !context ||
    !manager ||
    !config ||
    !owners?.length ||
    caller.readOnly ||
    config.gateway?.auth?.mode === "none" ||
    !source.scopes.includes("operator.admin") ||
    caller.requesterOrigin?.delegatedCreatorProfileId !== undefined ||
    !sessionId ||
    !runId ||
    caller.operationalRunInstance?.runId !== runId ||
    !isDashboardSessionKey(caller.sessionKey) ||
    caller.sessionKey !== options?.agentSessionKey ||
    caller.agentId !== options.agentId ||
    source.profileId !== GATEWAY_OWNER_PROFILE_ID ||
    !source.grant.owner ||
    source.participationCeiling ||
    source.originStartGrant ||
    caller.requesterOrigin?.sessionKey !== caller.sessionKey ||
    caller.requesterOrigin.operatorProfileId !== source.profileId
  ) {
    throw new ToolAuthorizationError(
      "Ask the signed-in Gateway owner to request the check in a new Control UI conversation with admin access.",
    );
  }
  assertAdmittedRunOperatorAuthority(source);
  caller.assertToolAllowed?.("nodes");
  caller.receiptAuthority?.();
  const { sessionKey, agentId } = caller;
  const identity = { sessionKey, agentId, sessionId, runId };
  const request = await captureOperatorToolGatewayRequestContinuationContext(
    { sessionKey, agentId },
    { method: "node.describe", params: { nodeId: node } },
  );
  if (!request) {
    throw new ToolAuthorizationError("This check requires a running Gateway.");
  }
  try {
    if (request.operatorAuthority?.profileId !== source.profileId) {
      throw new ToolAuthorizationError("The check lost its requesting owner.");
    }
    const lifetime = execRequestAbortSignal(owners, request.signal) ?? request.signal;
    const approvalSignal = AbortSignal.any([
      lifetime,
      ...(signal ? [signal] : []),
      ...(caller.approvalSignals ?? []),
    ]);
    const assertCurrent = () => {
      lifetime.throwIfAborted();
      request.assertCurrent();
      if (config !== getRuntimeConfigSnapshot()) {
        throw new Error("Gateway configuration changed. Request a new check.");
      }
    };
    const target = await captureSessionEventTargetForHost(agentId, sessionKey, {
      operatorAuthority: request.operatorAuthority,
      assertCurrent,
    });
    const { storePath, lifecycleRevision } = target;
    if (!storePath || target.sessionId !== sessionId || target.sessionKey !== sessionKey) {
      throw new ToolAuthorizationError("The requesting conversation changed.");
    }
    const inventory = await callAgentToolGatewayRequest<{
      nodes?: { nodeId: string; displayName?: string }[];
    }>({
      method: "node.list",
      params: {},
      signal: approvalSignal,
      timeoutMs,
      assertDispatchCurrent: assertCurrent,
    });
    const device = inventory.nodes?.find((entry) => entry.nodeId === node);
    if (!device) {
      throw new ToolInputError("Choose an exact device ID from nodes status.");
    }
    const label =
      device.displayName && /^[a-zA-Z0-9 _.-]{1,64}$/.test(device.displayName)
        ? ` (display name: ${device.displayName})`
        : "";
    approvalSignal.throwIfAborted();
    assertCurrent();
    const authorizeClient: QuestionClientAuthorization = (client, current) =>
      Boolean(
        canApproveSessionRequest(client, context) &&
        client.internal?.controlUiAdmin &&
        client.connect.scopes?.includes("operator.admin") &&
        client.connId &&
        !client.connectionSignal?.aborted &&
        client.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID &&
        (current === undefined ||
          (current?.agentId === agentId &&
            current.canonicalKey === sessionKey &&
            current.entry.sessionId === sessionId &&
            current.entry.lifecycleRevision === lifecycleRevision)),
      );
    const question = manager.request({
      agentId,
      sessionKey,
      runId,
      requesterRun: caller.operationalRunInstance,
      requesterLifetime: { signal: approvalSignal, release: () => {} },
      timeoutMs: Math.min(timeoutMs, MAX_APPROVAL_MS),
      registerHumanInputWait: caller.approvalAuthority
        ? (pending) => registerActiveEmbeddedRunHumanInputWait(caller.approvalAuthority!, pending)
        : undefined,
      authorizeClient,
      questions: [
        {
          questionId: "check",
          header: "Node check",
          question: `After ${delayMs} ms, check once whether node ${node}${label} is connected and advertises ${command}? Only the result goes to this chat. No command runs. Type /stop here to cancel pending work. Expires ${timeoutMs} ms after approval.`,
          options: [{ label: "Allow once" }, { label: "Deny" }],
          multiSelect: false,
          isOther: false,
          isSecret: false,
        },
      ],
      onResolved: (event) =>
        context.broadcast("question.resolved", event, { questionRecipient: authorizeClient }),
    });
    const taskId = question.id;
    let answer;
    try {
      context.broadcast("question.requested", question, {
        questionRecipient: authorizeClient,
        questionPending: () => manager.isPending(question),
      });
      answer = await manager.waitAnswer(taskId);
    } finally {
      if (manager.isPending(question)) {
        manager.cancel(taskId, "node-check-cancelled");
      }
    }
    approvalSignal.throwIfAborted();
    caller.receiptAuthority?.();
    assertCurrent();
    if (
      answer.status !== "answered" ||
      answer.answers.answers.check?.length !== 1 ||
      answer.answers.answers.check[0] !== "Allow once"
    ) {
      throw new ToolAuthorizationError("The node check was not approved.");
    }
    const approved = Date.now();
    const expiresAt = approved + timeoutMs;
    const run = async () => {
      await sleep(delayMs, lifetime);
      assertCurrent();
      const destination = await prepareSessionEventTargetForHost(target);
      try {
        const assertBound = () => {
          assertCurrent();
          destination.assertCurrent();
          const current = destination.readSessionSettings();
          if (
            current?.sessionId !== sessionId ||
            current.lifecycleRevision !== lifecycleRevision ||
            Date.now() >= expiresAt ||
            Date.now() < approved + delayMs
          ) {
            throw new Error("The node check expired or its conversation changed.");
          }
          assertSessionEventSettingsCurrent(target.settings, current);
        };
        assertBound();
        const result = await request
          .dispatch({
            assertCurrent: assertBound,
            signal: AbortSignal.any([
              lifetime,
              AbortSignal.timeout(Math.max(0, expiresAt - Date.now())),
            ]),
          })
          .catch((error: unknown) => {
            if (
              error instanceof GatewayClientRequestError &&
              error.gatewayCode === "INVALID_REQUEST" &&
              error.message === "unknown nodeId"
            ) {
              return undefined;
            }
            throw error;
          });
        assertBound();
        const text = formatNodeCheck(node, command, result);
        const receipt = await appendAssistantMessageToSessionTranscript({
          agentId,
          sessionKey,
          storePath,
          expectedSessionId: sessionId,
          expectedLifecycleRevision: lifecycleRevision ?? null,
          idempotencyKey: "node-check:" + taskId,
          assertCurrent: assertBound,
          text,
        });
        if (!receipt.ok) {
          throw new Error("Node check could not be delivered.");
        }
      } finally {
        destination.release();
      }
    };
    void runInDetachedAsyncContext(() =>
      withExecRequestTurn({ identity: { ...identity, storePath }, owners }, run),
    )
      .catch(() => {
        if (!lifetime.aborted) {
          context.logGateway.warn("Scheduled node check stopped before delivery.");
        }
      })
      .finally(request.release);
    return jsonResult({ status: "scheduled", taskId, expiresAt });
  } catch (error) {
    request.release();
    throw error;
  }
}
