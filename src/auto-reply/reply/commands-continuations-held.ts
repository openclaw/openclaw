import { assertAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { captureSessionRecipientAuthority } from "../../config/sessions/session-sharing-store.async.js";
import {
  approveHeldNotice,
  showHeldNoticeIntegrityReceipt,
} from "../../gateway/held-notice-approval.js";
import { getGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { scheduleSessionDelivery } from "../../infra/session-delivery-queue-runtime.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import type { HandleCommandsParams } from "./commands-types.js";

const denied = "An admitted administrator is required for held notices.";

export async function handleHeldNoticeCommand(
  params: HandleCommandsParams,
  sourceSessionKey: string,
  action: string,
  args: readonly string[],
): Promise<string> {
  const ctx = params.rootCtx ?? params.ctx;
  const channel = getCommandOwnerAuthority(ctx);
  const supplied = params.opts?.operatorAuthority;
  const authority = channel?.operatorAuthority
    ? !supplied || supplied === channel.operatorAuthority
      ? channel.operatorAuthority
      : undefined
    : getGatewayLocalUserIngress(ctx)
      ? supplied
      : undefined;
  if (!authority || !authority.grant.owner || !authority.profileId) {
    return denied;
  }
  assertAdmittedRunOperatorAuthority(authority);
  const destination = action === "release" ? args[1] : undefined;
  const destAgent = destination ? parseAgentSessionKey(destination)?.agentId : undefined;
  const sourceAgent = parseAgentSessionKey(sourceSessionKey)?.agentId;
  if (sourceAgent && sourceAgent !== params.agentId) {
    return denied;
  }
  const agents = authority.rolePolicy?.agents;
  if (
    agents &&
    agents !== "*" &&
    (!agents.includes(params.agentId) || (destAgent && !agents.includes(destAgent)))
  ) {
    return denied;
  }
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.signal?.throwIfAborted();
    params.commandInvocationSignal?.throwIfAborted();
    params.opts?.abortSignal?.throwIfAborted();
    params.command.assertAuthorizedCurrent?.();
    if (channel && !channel.isCurrent()) {
      throw new Error(denied);
    }
  };
  assertCurrent();
  if (action === "drain" && !args.length) {
    if (agents && agents !== "*") {
      return denied;
    }
    const inventory = await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type: "sessionDelivery.drainInventory", input: undefined }),
      { assertCurrent },
    );
    assertCurrent();
    return `Session delivery drain ${inventory.pending || inventory.held || inventory.owed ? "blocked" : "clear"}: ${inventory.pending} pending, ${inventory.held} held, ${inventory.owed} unpublished interruption notices.`;
  }
  if (action === "held" && !args.length) {
    const ids = await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "sessionDelivery.listHeld",
          input: { sourceSessionKey },
        }),
      { assertCurrent },
    );
    assertCurrent();
    return ids.length
      ? `Open held notices (${ids.length}):\n${ids.map((item) => item.id).join("\n")}`
      : "No open held notices for this session.";
  }
  const id = args[0];
  if (!id || (action === "release" ? args.length !== 2 || !destAgent : args.length !== 1)) {
    return "Use /continuations held, inspect <id>, audit <id>, release <id> <agent:… destination>, or drop <id>.";
  }
  const found = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "sessionDelivery.inspectHeld",
        input: { id, sourceSessionKey },
      }),
    { assertCurrent },
  );
  assertCurrent();
  if (found.status === "not_found") {
    return "Held notice not found in this session.";
  }
  if (found.status === "unverified") {
    return "No verified integrity receipt is available.";
  }
  if (found.status === "disposed" && action !== "audit") {
    if (action !== "inspect") {
      return `Notice ${id} already has an administrator decision: ${found.decision.action}. Nothing changed.`;
    }
    return `Notice ${id} has an administrator decision: ${found.decision.action}.`;
  }
  if (action === "inspect") {
    return `Notice ${id} is open and held. Inspection does not release it.`;
  }
  if (action !== "drop" && action !== "release" && action !== "audit") {
    return "Unknown held notice action.";
  }
  const gateway = getInProcessGatewayRequestContext(readChannelContextGatewayContextResolver(ctx));
  if (!gateway?.questionManager) {
    return "Held notice unchanged. This action requires confirmation by an authenticated administrator in the Gateway.";
  }
  const digest = found.status === "held" ? found.digest : found.decision.originalSha256;
  if (!digest) {
    return "No verified integrity receipt is available.";
  }
  const target =
    destination && destAgent
      ? await captureSessionRecipientAuthority(
          {
            agentId: destAgent,
            sessionKey: destination,
          },
          { includeNoticeTarget: true },
        )
      : undefined;
  if (
    action === "release" &&
    (!target?.noticeTarget ||
      target.noticeTarget.sessionKey !== destination ||
      target.noticeTarget.agentId !== destAgent)
  ) {
    return "The destination cannot be verified. The notice remains held.";
  }
  const item = { id, sourceSessionKey, actor: authority.profileId };
  const review = {
    gateway,
    actor: item.actor,
    agentId: params.agentId,
    sessionKey: sourceSessionKey,
    assertCurrent,
    signal: params.commandInvocationSignal ?? params.opts?.abortSignal ?? authority.signal,
  };
  const command =
    action === "release" && target
      ? { ...item, action: "release" as const, destination: target }
      : action === "audit"
        ? { ...item, action: "audit" as const }
        : { ...item, action: "drop" as const };
  const approval = await approveHeldNotice({
    ...review,
    command,
    digest,
    databasePath: context.admission.databasePath,
  });
  if (!approval) {
    return "Not approved. The held notice was not changed.";
  }
  approval.assertCurrent();
  if (command.action === "audit") {
    const receipt = await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type: "sessionDelivery.auditHeld", input: command }),
      approval,
    );
    approval.assertCurrent();
    if (receipt.status !== "receipt") {
      return "No verified integrity receipt is available.";
    }
    const shown = await showHeldNoticeIntegrityReceipt({
      ...review,
      assertCurrent: approval.assertCurrent,
      receipt:
        `Integrity receipt\nItem: ${receipt.item}\nSource: ${receipt.source}\nBytes: ${receipt.bytes}\nSHA-256: ${receipt.digest}\n` +
        (receipt.decision
          ? `ADMIN ${receipt.decision.action}; actor ${receipt.decision.actor}; approval ${receipt.decision.approval}; time ${receipt.decision.at}.${receipt.decision.audience ? ` Audience: ${receipt.decision.audience}.` : ""}`
          : "Open and held. No disposition."),
    });
    return shown
      ? "Integrity receipt shown privately to the authorized administrator. No disposition was made."
      : "Audit view closed. No disposition was made.";
  }
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "sessionDelivery.decideHeld",
        input: command,
      }),
    approval,
  );
  if (result.status === "item_changed") {
    return "Held notice changed since approval. Review the current item before deciding.";
  }
  if (result.status === "not_held") {
    return "Held notice not found in this session.";
  }
  if (result.status === "unverified") {
    return "This notice could not be verified. No disposition was made.";
  }
  if (result.status === "already_decided") {
    return `Notice ${id} already has an administrator decision: ${result.decision.action}. Nothing changed.`;
  }
  if (result.decision.releaseId) {
    await scheduleSessionDelivery(result.decision.releaseId, context);
  }
  return `Administrator decision recorded for ${id}: ${result.decision.action}${destination ? ` to ${destination}` : ""}.`;
}
