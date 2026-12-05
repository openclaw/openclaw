import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { QuestionRecord } from "../../packages/gateway-protocol/src/schema/questions.js";

/** Older clients validate closed question records. Keep the explanation visible in their existing prompt. */
export function questionForClient(record: QuestionRecord, caps?: string[]): QuestionRecord {
  if (!record.message || hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE)) {
    return record;
  }
  const { message, questions, ...rest } = record;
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
