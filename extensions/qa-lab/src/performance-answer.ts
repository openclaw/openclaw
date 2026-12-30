import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";

export const QA_PERFORMANCE_EXPECTED_ANSWER = "QA_PERFORMANCE_OK";

export function assertQaPerformanceAnswer(value: unknown, answer = QA_PERFORMANCE_EXPECTED_ANSWER) {
  if (!isRecord(value)) {
    throw new Error("final assistant answer is not structured");
  }
  if (Array.isArray(value.messages)) {
    const last = value.messages.findLast((item) => isRecord(item) && item.role === "assistant");
    if (!isRecord(last) || extractGatewayMessageText(last).trim() !== answer) {
      throw new Error("final assistant history answer did not match the requested marker");
    }
    return;
  }
  const result = isRecord(value.result) ? value.result : value;
  const payloads = Array.isArray(result.payloads) ? result.payloads : [];
  const final = payloads.findLast(
    (item) => isRecord(item) && typeof item.text === "string" && item.text.trim(),
  );
  if (!isRecord(final) || typeof final.text !== "string" || final.text.trim() !== answer) {
    throw new Error("final assistant answer did not match the requested marker");
  }
}
