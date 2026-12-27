import type { QuestionRequestQuestion } from "../../../packages/gateway-protocol/src/index.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { resolveControlUiSessionLinkBase } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runWithQuestionChannelDeliveries } from "../../infra/question-channel-runtime.js";
import { buildAgentHarnessQuestionPromptPayload } from "../harness/user-input-bridge.js";

export type QuestionPromptToolName = "ask_user" | "secrets";

export type QuestionPromptQuestion = QuestionRequestQuestion & {
  secretStoreExisting?: { allowedHosts?: readonly string[] };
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
    const sanitizeHost = (host: string) =>
      host
        .replace(
          /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200d\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069]/g,
          "",
        )
        .trim();
    const visibleHosts = (hosts?: readonly string[]) =>
      (hosts ?? []).map(sanitizeHost).filter((host) => /^[A-Za-z0-9.*-]+$/.test(host));
    const formatHosts = (hosts?: readonly string[]) => {
      const clean = visibleHosts(hosts);
      if (!clean.length) {
        return "none";
      }
      const shown = clean.slice(0, 8);
      return shown.join(", ") + (clean.length > 8 ? ` +${clean.length - 8} more` : "");
    };
    let existingText = "";
    if (existing) {
      if (binding.kind !== "secret") {
        existingText = " This credential already exists — submitting replaces its value.";
      } else {
        const currentHosts = existing.allowedHosts ?? [];
        const requestedHosts = binding.allowedHosts ?? currentHosts;
        const hostSet = (hosts: readonly string[]) =>
          new Set(visibleHosts(hosts).map((host) => host.toLowerCase()));
        const currentSet = hostSet(currentHosts);
        const requestedSet = hostSet(requestedHosts);
        const sameHosts =
          currentSet.size === requestedSet.size &&
          [...currentSet].every((host) => requestedSet.has(host));
        existingText = sameHosts
          ? ` This credential already exists — submitting replaces its value (allowed hosts unchanged: ${formatHosts(currentHosts)}).`
          : ` This credential already exists — submitting replaces its value and its allowed hosts (currently allowed: ${formatHosts(currentHosts)}; this request: ${formatHosts(requestedHosts)}).`;
      }
    }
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
