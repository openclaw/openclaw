import { randomUUID } from "node:crypto";
import type {
  QuestionGetResult,
  QuestionResolveResult,
} from "../../packages/gateway-protocol/src/schema/questions.js";
import {
  bindAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
} from "../agents/tools/in-process-gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";

type Form = {
  ticket: string;
  senderId: string;
  accountId: string;
  description: string;
  expiresAtMs: number;
  submit: (value: string) => Promise<void>;
};

// The tool owns the capability, not the adapter. Never reconstruct it from a
// persisted component, an application callback or a public question ID.
const forms = resolveGlobalMap<string, Form>(
  Symbol.for("openclaw.discordCredentialForms"),
  "close-and-restart",
);

export function readDiscordCredentialForm(questionId: string) {
  const form = forms.get(questionId);
  if (form && form.expiresAtMs > Date.now()) {
    return { ticket: form.ticket, senderId: form.senderId, description: form.description };
  }
  return undefined;
}

export async function registerDiscordCredentialForm(params: {
  config?: OpenClawConfig;
  questionId: string;
  agentChannel?: string;
  agentAccountId?: string;
  requesterSenderId?: string | null;
}) {
  const senderId = params.requesterSenderId?.trim();
  if (
    process.env.OPENCLAW_DISCORD_CREDENTIAL_FORMS !== "1" ||
    params.agentChannel !== "discord" ||
    !senderId ||
    !/^\d{1,20}$/u.test(senderId) ||
    !params.agentAccountId
  ) {
    return;
  }
  const context = getInProcessGatewayToolContext();
  if (!context || context.localEmbedded) {
    return;
  }
  const id = params.questionId;
  const request = bindAgentToolGatewayRequest({ hostedOnly: true });
  const options = {
    config: params.config ?? {},
    scopes: ["operator.questions" as const],
    clientDisplayName: "Discord credential form",
  };
  const result = await request<QuestionGetResult>({
    ...options,
    method: "question.get",
    params: { id },
  });
  const record = result.question;
  const field = record.questions.length === 1 ? record.questions[0] : undefined;
  const binding = field?.secretStore;
  if (
    record.id !== id ||
    record.status !== "pending" ||
    !field?.isSecret ||
    !binding ||
    binding.kind !== "secret"
  ) {
    return;
  }
  const hosts = binding.allowedHosts ?? [];
  const destinations = hosts.join(", ");
  if (destinations.length > 512 || hosts.some((host) => !/^[a-zA-Z0-9.*-]+$/u.test(host))) {
    return;
  }
  const description = `${field.secretStoreExisting ? "Replace" : "Create"} shared secret ${binding.name}. Allowed hosts: ${destinations || "none specified"}.`;
  const form: Form = {
    ticket: randomUUID(),
    senderId,
    accountId: params.agentAccountId,
    description,
    expiresAtMs: record.expiresAtMs,
    submit: async (value) => {
      await request<QuestionResolveResult>({
        ...options,
        method: "question.resolve",
        params: { id, answers: { answers: { [field.questionId]: [value] } }, resolvedBy: senderId },
      });
    },
  };
  forms.set(id, form);
  return () => {
    if (forms.get(id) === form) {
      forms.delete(id);
    }
  };
}

export async function submitDiscordCredentialForm(params: {
  ticket: string;
  accountId: string;
  senderId: string;
  value: string;
}): Promise<"stored" | "saved-refresh-failed" | "denied" | "inactive" | "unknown"> {
  if (process.env.OPENCLAW_DISCORD_CREDENTIAL_FORMS !== "1") {
    return "inactive";
  }
  for (const [id, form] of forms) {
    if (form.ticket !== params.ticket) {
      continue;
    }
    if (!params.value || params.senderId !== form.senderId || params.accountId !== form.accountId) {
      return "denied";
    }
    // Claim synchronously. Never retry a write whose outcome is unknown.
    forms.delete(id);
    if (form.expiresAtMs <= Date.now()) {
      return "inactive";
    }
    try {
      await form.submit(params.value);
      return "stored";
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Secret store entry was saved, but runtime refresh failed.")
      ) {
        return "saved-refresh-failed";
      }
      const reason = (error as { details?: { reason?: unknown } } | null)?.details?.reason;
      return reason === "QUESTION_NOT_FOUND" || reason === "QUESTION_ALREADY_TERMINAL"
        ? "inactive"
        : "unknown";
    }
  }
  return "inactive";
}
