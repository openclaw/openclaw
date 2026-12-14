import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { QuestionRecord } from "../../packages/gateway-protocol/src/schema/questions.js";

export function supportsQuestionRequester(caps?: string[]) {
  return hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.QUESTION_REQUESTER_SESSION);
}

/** Older clients validate closed question records. Keep the explanation visible in their existing prompt. */
export function questionForClient(
  record: QuestionRecord,
  caps?: string[],
  requesterSessionKey?: string | null,
): QuestionRecord {
  const projected =
    requesterSessionKey !== undefined && supportsQuestionRequester(caps)
      ? { ...record, requesterSessionKey }
      : record;
  if (!projected.message || hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE)) {
    return projected;
  }
  const { message, questions, ...rest } = projected;
  const fields: QuestionRecord["questions"] = [];
  for (const question of questions) {
    fields.push(
      question.question === message
        ? question
        : { ...question, question: `${message}\n\n${question.question}` },
    );
  }
  return { ...rest, questions: fields };
}
