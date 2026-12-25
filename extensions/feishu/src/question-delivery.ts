import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { ClawdbotConfig } from "../runtime-api.js";
import { editMessageFeishu } from "./send.js";

function buildFeishuQuestionFinalCard(
  card: Record<string, unknown>,
  statusLine: string,
): Record<string, unknown> {
  const body = isRecord(card.body) ? card.body : {};
  const elements = Array.isArray(body.elements) ? body.elements : [];
  return {
    ...card,
    body: {
      ...body,
      elements: [
        ...elements.filter((element) => !isRecord(element) || element.tag !== "button"),
        { tag: "markdown", content: `<font color='grey'>${statusLine}</font>` },
      ],
    },
  };
}

export async function registerFeishuQuestionCardDelivery(params: {
  cfg: ClawdbotConfig;
  accountId?: string;
  payload: { channelData?: Record<string, unknown> };
  card: Record<string, unknown>;
  result: { messageId?: string };
}): Promise<void> {
  const askUser = isRecord(params.payload.channelData?.askUser)
    ? params.payload.channelData.askUser
    : undefined;
  const questionId = askUser?.questionId;
  const messageId = params.result.messageId;
  if (
    typeof questionId !== "string" ||
    !questionId ||
    typeof messageId !== "string" ||
    !messageId
  ) {
    return;
  }
  questionGatewayRuntime.registerChannelDelivery({
    questionId,
    deliveryId: messageId,
    finalize: async (statusLine) => {
      await editMessageFeishu({
        cfg: params.cfg,
        messageId,
        card: buildFeishuQuestionFinalCard(params.card, statusLine),
        accountId: params.accountId,
      });
    },
  });
}
