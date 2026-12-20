import { randomUUID } from "node:crypto";
import type {
  SystemAgentChatParams,
  SystemAgentChatResult,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SystemAgentChatEngine } from "../../system-agent/chat-engine.js";
import type { createSystemAgentTranscriptStore } from "../../system-agent/transcript-store.js";
import type { GatewaySystemAgentSession } from "./shared-types.js";

type SystemAgentChatReply = Awaited<ReturnType<SystemAgentChatEngine["handle"]>>;
export function buildSystemAgentRejoinResult(params: {
  sessionId: string;
  welcome: string;
  optionalWelcome?: boolean;
  welcomeQuestion?: SystemAgentChatResult["question"];
  engine: Pick<SystemAgentChatEngine, "decorateRejoinReply">;
}): SystemAgentChatResult {
  const rejoin = params.engine.decorateRejoinReply({ text: params.welcome, action: "none" });
  return {
    sessionId: params.sessionId,
    reply: rejoin.text || params.welcome,
    optionalWelcome:
      params.optionalWelcome === true &&
      !rejoin.sensitive &&
      !rejoin.wizardInputPending &&
      !rejoin.step &&
      !rejoin.question,
    action: "none",
    ...(rejoin.sensitive === true ? { sensitive: true } : {}),
    ...(rejoin.wizardInputPending === true ? { wizardInputPending: true } : {}),
    ...(rejoin.step ? { step: rejoin.step } : {}),
    ...(rejoin.question
      ? { question: rejoin.question }
      : params.welcomeQuestion
        ? { question: params.welcomeQuestion }
        : {}),
  };
}

// Called under the system-agent execution lock, after authenticating the original
// session owner. An expired session must never enter the greeting or creation path.
export async function reviewPendingSetupChange(
  sessionId: string,
  session: GatewaySystemAgentSession | undefined,
  review: NonNullable<SystemAgentChatParams["reviewPending"]>,
  assertCurrent: () => void,
): Promise<SystemAgentChatResult> {
  const unavailable = {
    sessionId,
    action: "none" as const,
    reply:
      "This setup decision is no longer pending. Check the current settings before requesting a fresh proposal.",
  };
  const pending = session?.engine.getPendingOperatorProposal();
  if (!session || !pending || session.pendingApproval) {
    return unavailable;
  }
  function present(live: GatewaySystemAgentSession, proposalHash: string): SystemAgentChatResult {
    const { question } = live.engine.decorateRejoinReply({ text: "", action: "none" });
    if (question?.id !== "operation-approval") {
      return unavailable;
    }
    if (live.reviewedDirectProposal?.proposalHash !== proposalHash) {
      live.reviewedDirectProposal = { id: randomUUID(), proposalHash };
    }
    return {
      sessionId,
      action: "none",
      reply: question.question,
      proposalId: live.reviewedDirectProposal.id,
    };
  }
  if (review === "inspect") {
    return present(session, pending.hash);
  }
  const receipt = session.reviewedDirectProposal;
  if (!receipt || receipt.id !== review.proposalId || receipt.proposalHash !== pending.hash) {
    return unavailable;
  }
  assertCurrent();
  delete session.reviewedDirectProposal;
  const result = await session.engine.resolveOperatorApproval(
    review.decision,
    receipt.proposalHash,
    assertCurrent,
  );
  if (!result) {
    return unavailable;
  }
  const next = session.engine.getPendingOperatorProposal();
  return next
    ? present(session, next.hash)
    : buildSystemAgentChatResult({ sessionId, reply: result });
}

export function getSystemAgentChatInputError(params: SystemAgentChatParams): string | undefined {
  if (
    params.reviewPending !== undefined &&
    Object.keys(params).some((key) => key !== "sessionId" && key !== "reviewPending")
  ) {
    return "Review a pending setup change separately from other chat actions.";
  }
  if (params.message !== undefined && params.wizardAnswer !== undefined) {
    return "Send either message or wizardAnswer, not both.";
  }
  if (params.wizardAnswer !== undefined && params.delegation !== undefined) {
    return "Delegated OpenClaw sessions cannot submit structured wizard answers.";
  }
  if (params.wizardAnswer !== undefined && params.reset === true) {
    return "A wizard answer cannot reset its OpenClaw chat session.";
  }
  if (
    params.wizardCancel !== undefined &&
    (params.message !== undefined || params.wizardAnswer !== undefined)
  ) {
    return "Send wizardCancel without a message or wizardAnswer.";
  }
  if (params.wizardCancel !== undefined && params.delegation !== undefined) {
    return "Delegated OpenClaw sessions cannot cancel hosted wizards.";
  }
  if (params.wizardCancel !== undefined && params.reset === true) {
    return "A wizard cancel cannot reset its OpenClaw chat session.";
  }
  return undefined;
}

export async function runSystemAgentChatInput(params: {
  engine: Pick<SystemAgentChatEngine, "answerWizard" | "cancelWizard" | "handle">;
  input: SystemAgentChatParams;
  askWorker?: (message: string) => Promise<string>;
}): Promise<SystemAgentChatReply | undefined> {
  if (params.input.wizardAnswer !== undefined) {
    return await params.engine.answerWizard(params.input.wizardAnswer);
  }
  if (params.input.wizardCancel !== undefined) {
    return await params.engine.cancelWizard(params.input.wizardCancel);
  }
  if (params.input.message === undefined) {
    return undefined;
  }
  if (params.input.delegation === undefined && (params.askWorker || params.input.context)) {
    return await params.engine.handle(params.input.message, {
      ...(params.input.context ? { uiContext: params.input.context } : {}),
      ...(params.askWorker ? { askWorker: params.askWorker } : {}),
    });
  }
  return await params.engine.handle(params.input.message);
}

export function buildSystemAgentChatResult(params: {
  sessionId: string;
  reply: SystemAgentChatReply;
}): SystemAgentChatResult {
  const action =
    params.reply.action === "open-tui"
      ? "open-agent"
      : params.reply.action === "open-setup"
        ? "none"
        : params.reply.action;
  return {
    sessionId: params.sessionId,
    reply:
      params.reply.text ||
      (action === "open-agent"
        ? "Setup here is done — continue with your agent."
        : "Nothing to change."),
    action,
    ...(params.reply.handoff?.kind === "model-accounts"
      ? { handoff: { kind: "model-accounts" as const } }
      : {}),
    ...(action === "open-agent" && params.reply.agentDraft
      ? { agentDraft: params.reply.agentDraft }
      : {}),
    ...(action === "open-agent" &&
    params.reply.handoff?.kind === "open-tui" &&
    params.reply.handoff.agentId
      ? { agentId: params.reply.handoff.agentId }
      : {}),
    ...(params.reply.sensitive === true ? { sensitive: true } : {}),
    ...(params.reply.wizardInputPending === true ? { wizardInputPending: true } : {}),
    ...(params.reply.question ? { question: params.reply.question } : {}),
    ...(params.reply.step ? { step: params.reply.step } : {}),
  };
}

export async function persistSystemAgentEngineHistory(
  engine: GatewaySystemAgentSession["engine"],
  startIndex: number,
  transcript: ReturnType<typeof createSystemAgentTranscriptStore>,
): Promise<void> {
  const at = Date.now();
  for (const turn of engine.historySince(startIndex)) {
    await transcript.appendTurn({ ...turn, at });
  }
}
