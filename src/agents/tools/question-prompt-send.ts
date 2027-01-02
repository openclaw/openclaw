import type { QuestionRequestQuestion } from "../../../packages/gateway-protocol/src/index.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { resolveControlUiSessionLinkBase } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runWithQuestionChannelDeliveries } from "../../infra/question-channel-runtime.js";
import { buildAgentHarnessQuestionPromptPayload } from "../harness/user-input-bridge.js";

export type QuestionPromptToolName = "ask_user" | "secrets";

export type QuestionPromptQuestion = QuestionRequestQuestion & {
  secretStoreExisting?: {
    updatedAtMs?: number;
    updatedBy?: string;
    allowedHosts?: readonly string[];
  };
};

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
  questions: readonly QuestionPromptQuestion[];
  config?: OpenClawConfig;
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
    const existing = questions[0]?.secretStoreExisting;
    const existingText = existing
      ? " This credential already exists \u2014 submitting replaces its value."
      : "";
    const text = controlUiBase
      ? `🔑 Agent requests credential ${binding.name} (${binding.kind}).${existingText} Reply is disabled for secrets — open to provide it: ${controlUiBase}/ask/${encodeURIComponent(questionId)}`
      : "Credential request unavailable here: no reachable Control UI link. Open a trusted Control UI or native app and retry, or ask the operator to enable Control UI and configure gateway.publicOrigin. Never send credentials in chat.";
    await send({ text, channelData: { askUser: { questionId } } });
    if (!controlUiBase) {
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
