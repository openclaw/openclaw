import type { QuestionRequestQuestion } from "../../../packages/gateway-protocol/src/index.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { resolveControlUiSessionLinkBase } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readDiscordCredentialForm } from "../../infra/discord-credential-form.js";
import { runWithQuestionChannelDeliveries } from "../../infra/question-channel-runtime.js";
import { buildAgentHarnessQuestionPromptPayload } from "../harness/user-input-bridge.js";

export type QuestionPromptToolName = "ask_user" | "secrets";

export type QuestionPromptSend = (
  payload: ReplyPayload,
  options?: { signal?: AbortSignal },
) => void | Promise<void>;

export type QuestionPromptDelivery = {
  send: QuestionPromptSend;
  messageChannel?: string;
};

export class QuestionPromptUnavailableError extends Error {}

export async function sendQuestionToolPrompt(params: {
  toolName: QuestionPromptToolName;
  questionId: string;
  questions: readonly QuestionRequestQuestion[];
  config?: OpenClawConfig;
  messageChannel?: string;
  send: QuestionPromptSend;
  signal?: AbortSignal;
}): Promise<void> {
  const { questionId, questions } = params;
  const send: QuestionPromptSend = (payload) =>
    runWithQuestionChannelDeliveries([questionId], () =>
      params.signal ? params.send(payload, { signal: params.signal }) : params.send(payload),
    );
  if (params.toolName === "secrets") {
    const binding = questions[0]?.secretStore;
    if (!binding) {
      return;
    }
    const controlUiBase = resolveControlUiSessionLinkBase(params.config);
    const discordNative =
      params.messageChannel?.toLowerCase() === "discord"
        ? readDiscordCredentialForm(questionId)
        : undefined;
    const text = discordNative
      ? `🔑 ${discordNative.description} Use a trusted OpenClaw client${controlUiBase ? ": " + controlUiBase + "/ask/" + encodeURIComponent(questionId) : ""}. Optional Discord form: Discord receives the unmasked credential. Never reply in chat with the secret.`
      : controlUiBase
        ? `🔑 Agent requests credential ${binding.name} (${binding.kind}). Reply is disabled for secrets — open to provide it: ${controlUiBase}/ask/${encodeURIComponent(questionId)}`
        : "Credential request unavailable here: no reachable Control UI link. Open a trusted Control UI or native app and retry, or ask the operator to enable Control UI and configure gateway.publicOrigin. Never send credentials in chat.";
    // Correlation binds native entry to the pending protected-store question.
    await send({
      text,
      channelData: {
        askUser: { questionId },
        ...(discordNative
          ? {
              discord: {
                credentialTicket: discordNative.ticket,
                // Opening a modal is not a submission. Keep the trigger available if dismissed.
                components: {
                  reusable: true,
                  // The adapter renders payload.text as fallback text; do not duplicate it in blocks.
                  modal: {
                    title: `Enter ${binding.name}`.slice(0, 45),
                    allowedUsers: [discordNative.senderId],
                    triggerLabel: "Use Discord (unmasked)",
                    triggerStyle: "primary",
                    fields: [{ type: "text", name: "secret", label: "Credential", required: true }],
                  },
                },
              },
            }
          : {}),
      },
    });
    if (!discordNative && !controlUiBase) {
      // A visible blocker is not a delivered entry form; cancel the pending wait.
      throw new QuestionPromptUnavailableError(text);
    }
    return;
  }
  await send(
    buildAgentHarnessQuestionPromptPayload({
      questionId,
      questions: questions.map(({ questionId: id, ...question }) =>
        Object.assign(question, { id }),
      ),
      options: { intro: "Question for you:" },
    }),
  );
}
