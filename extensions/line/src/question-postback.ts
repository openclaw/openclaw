import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

const QUESTION_ID_PARAM = "line.question";
const OPTION_INDEX_PARAM = "line.option";
const POSTBACK_DATA_MAX_BYTES = 300;

export type LineQuestionPostback = { questionId: string; optionIndex: number };

export function buildLineQuestionPostbackData(callback: LineQuestionPostback): string | undefined {
  const questionId = normalizeOptionalString(callback.questionId);
  if (!questionId) {
    return undefined;
  }
  const params = new URLSearchParams({ [QUESTION_ID_PARAM]: questionId });
  if (!Number.isInteger(callback.optionIndex) || callback.optionIndex < 0) {
    return undefined;
  }
  params.set(OPTION_INDEX_PARAM, String(callback.optionIndex));
  const data = params.toString();
  return Buffer.byteLength(data, "utf8") <= POSTBACK_DATA_MAX_BYTES ? data : undefined;
}

export function parseLineQuestionPostbackData(data: string): LineQuestionPostback | undefined {
  if (!data.includes(QUESTION_ID_PARAM)) {
    return undefined;
  }
  const params = new URLSearchParams(data);
  const questionId = normalizeOptionalString(params.get(QUESTION_ID_PARAM));
  if (!questionId) {
    return undefined;
  }
  const rawIndex = normalizeOptionalString(params.get(OPTION_INDEX_PARAM));
  if (!rawIndex || !/^\d+$/.test(rawIndex)) {
    return undefined;
  }
  const optionIndex = Number(rawIndex);
  if (!Number.isSafeInteger(optionIndex)) {
    return undefined;
  }
  return { questionId, optionIndex };
}

export function isLineQuestionPostbackData(data: string): boolean {
  return new URLSearchParams(data).has(QUESTION_ID_PARAM);
}

export async function resolveLineQuestionPostback(params: {
  cfg: OpenClawConfig;
  callback: LineQuestionPostback;
  senderId?: string;
  accountId: string;
  authorize: () => boolean | Promise<boolean>;
}): Promise<{ status: "answered" | "already-terminal" | "denied" | "failed" }> {
  try {
    const { questionGatewayRuntime } = await import("openclaw/plugin-sdk/question-gateway-runtime");
    const result = await questionGatewayRuntime.resolveOption({
      cfg: params.cfg,
      questionId: params.callback.questionId,
      version: 2,
      caller: { channelId: "line", accountId: params.accountId, senderId: params.senderId ?? null },
      clientDisplayName: `LINE question (${params.accountId})`,
      optionIndex: params.callback.optionIndex,
      authorize: params.authorize,
    });
    if (
      result.status === "answered" ||
      result.status === "already-terminal" ||
      result.status === "denied"
    ) {
      return { status: result.status };
    }
    return { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}
