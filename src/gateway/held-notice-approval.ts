import {
  validateQuestionRequestParams,
  type Question,
} from "../../packages/gateway-protocol/src/index.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import type { HeldNoticeApprovalCommand } from "../infra/session-delivery-queue.held.worker.js";
import { createSqliteWorkerWriteAdmission } from "../infra/sqlite-worker-store.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import {
  authorizeCurrentOperatorRoleScopes,
  resolveOperatorRolePolicy,
} from "./operator-role-policy.js";
import { questionShapeError } from "./question-validation.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";

type ReviewContext = {
  gateway: GatewayRequestContext;
  agentId: string;
  assertCurrent: () => void;
  signal?: AbortSignal;
};

async function reviewHeldNotice(
  params: ReviewContext & {
    actor: string;
    agents: readonly string[];
    sessionKey?: string;
    prompt: string;
    informational?: true;
  },
) {
  const { gateway, assertCurrent } = params;
  const manager = gateway.questionManager;
  if (!manager) {
    return undefined;
  }
  const authorized = (client: GatewayClient | null) => {
    try {
      assertCurrent();
      if (
        !client ||
        client.invalidated ||
        client.connectionSignal?.aborted ||
        (client.connect.role ?? "operator") !== "operator" ||
        client.authenticatedUserProfile?.profileId !== params.actor ||
        client.internal?.syntheticClient ||
        client.internal?.agentRuntimeIdentity ||
        client.internal?.agentToolCaller ||
        client.internal?.operatorRunAuthority ||
        client.internal?.approvalRuntime ||
        !operatorScopeSatisfied("operator.admin", client.connect.scopes ?? [])
      ) {
        return false;
      }
      client.internal?.operatorAccessAuthority?.assertCurrent();
      const cfg = gateway.getRuntimeConfig();
      if (authorizeCurrentOperatorRoleScopes(client, cfg)) {
        return false;
      }
      const agents = resolveOperatorRolePolicy(client, cfg)?.agents;
      return !agents || agents === "*" || params.agents.every((agent) => agents.includes(agent));
    } catch {
      return false;
    }
  };
  let answerer: GatewayClient | null = null;
  let retired = false;
  const assertAnswerer = () => {
    if (retired || !authorized(answerer)) {
      retired = true;
      throw new Error("Held notice approval is no longer authorized.");
    }
  };
  assertCurrent();
  const accept = params.informational ? "Done" : "Approve once";
  const questions: Question[] = [
    {
      questionId: "held_notice",
      header: "Held notice",
      question: params.prompt,
      options: params.informational ? [{ label: accept }] : [{ label: accept }, { label: "Deny" }],
      ...(params.informational ? { presentation: "form" } : {}),
      multiSelect: false,
      isOther: false,
      isSecret: false,
    },
  ];
  const request = {
    ...(params.sessionKey ? { agentId: params.agentId, sessionKey: params.sessionKey } : {}),
    questions,
  };
  if (
    !validateQuestionRequestParams(request) ||
    questionShapeError(questions, { allowPlainSecretQuestions: false, validateUrls: true })
  ) {
    return undefined;
  }
  const question = manager.request({
    ...request,
    timeoutMs: 120_000,
    authorizeClient: authorized,
    bindAnswerer: (client) => {
      if (!authorized(client)) {
        throw new Error("An authenticated administrator must authorize this action.");
      }
      answerer = client;
      assertAnswerer();
    },
    isRequesterActive: () => {
      try {
        assertCurrent();
        return true;
      } catch {
        return false;
      }
    },
    onResolved: (event) => {
      gateway.broadcast("question.resolved", event, { questionRecipient: authorized });
    },
  });
  const cancel = () => {
    if (manager.get(question.id)?.status === "pending") {
      manager.cancel(question.id, "cancelled");
    }
  };
  params.signal?.addEventListener("abort", cancel, { once: true });
  try {
    assertCurrent();
    gateway.broadcast("question.requested", question, { questionRecipient: authorized });
    const answer = await manager.waitAnswer(question.id);
    assertCurrent();
    if (
      answer.status !== "answered" ||
      answer.answers.answers.held_notice?.length !== 1 ||
      answer.answers.answers.held_notice[0] !== accept
    ) {
      return undefined;
    }
    assertAnswerer();
    return { approvalId: question.id, assertCurrent: assertAnswerer };
  } finally {
    params.signal?.removeEventListener("abort", cancel);
    cancel();
  }
}

export async function approveHeldNotice(
  params: ReviewContext & {
    command: HeldNoticeApprovalCommand;
    digest: string;
    databasePath: string;
  },
) {
  const command = structuredClone(params.command);
  const { digest, databasePath } = params;
  const target = command.action === "release" ? command.destination.noticeTarget : undefined;
  if (command.action === "release" && (!target || !command.destination.noticeOccurrence)) {
    return undefined;
  }
  const approval = await reviewHeldNotice({
    ...params,
    actor: command.actor,
    sessionKey: command.action === "audit" ? undefined : command.sourceSessionKey,
    agents: target ? [params.agentId, target.agentId] : [params.agentId],
    prompt:
      `Item: ${JSON.stringify(command.action === "audit" ? sha256Hex(command.id) : command.id)}\nAction: ${command.action}\nOriginal SHA-256: ${digest}` +
      (target && command.action === "release"
        ? `\nDestination: ${JSON.stringify(target.sessionKey)}\nAudience: ${JSON.stringify({ type: target.ownerType, id: target.ownerId })}\nAudience binding: ${sha256Hex(JSON.stringify(command.destination))}`
        : ""),
  });
  if (!approval) {
    return undefined;
  }
  return {
    assertCurrent: approval.assertCurrent,
    createAdmission: createSqliteWorkerWriteAdmission(approval.assertCurrent, [databasePath], {
      kind: command.action === "audit" ? "held-notice-audit" : "held-notice-disposition",
      approvalId: approval.approvalId,
      digest,
      command,
    }),
  };
}

export function showHeldNoticeIntegrityReceipt(
  params: ReviewContext & { actor: string; sessionKey: string; receipt: string },
) {
  return reviewHeldNotice({
    ...params,
    agents: [params.agentId],
    sessionKey: undefined,
    prompt: params.receipt,
    informational: true,
  });
}
