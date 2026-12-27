import { isRecord } from "@openclaw/normalization-core/record-coerce";
const REASONING_CONTENT_REPLAY_MODEL_IDS = new Set([
  "deepseek-v4-flash",
  "deepseek-v4-pro",
  "deepseek-v4.1-flash-1017-oq3e",
  "deepseek-v4.1-flash-1017-oq3e-mtp",
  "deepseek-v4.1-flash-1017-oq3e-ngram-mtp",
  "kimi-for-coding",
  "kimi-k2.5",
  "kimi-k2.6",
  "kimi-k2.7-code",
  "kimi-k2.7-code-highspeed",
  "kimi-k3",
  "kimi-k3.1-pro",
  "kimi-k3.1-pro-highspeed",
  "kimi-k2-thinking",
  "kimi-k2-thinking-turbo",
  "mimo-v2-pro",
  "mimo-v2-omni",
  "mimo-v2.5",
  "mimo-v2.5-pro",
  "mimo-v2.6-flash",
  "mimo-v2.6-pro",
  "mimo-v2.6-pro-ultraspeed",
]);

const REASONING_CONTENT_REPLAY_TIER_SUFFIXES = ["-free", "-paid", "-trial"] as const;

function stripReasoningContentReplayTierSuffix(modelId: string): string {
  for (const suffix of REASONING_CONTENT_REPLAY_TIER_SUFFIXES) {
    if (modelId.length > suffix.length && modelId.endsWith(suffix)) {
      return modelId.slice(0, -suffix.length);
    }
  }
  return modelId;
}

export function requiresReasoningContentReplay(modelId: unknown): boolean {
  if (typeof modelId !== "string") {
    return false;
  }
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  const parts = normalized.split("/").filter(Boolean);
  const finalPart = parts[parts.length - 1] ?? normalized;
  const candidates = [finalPart];
  const colonParts = finalPart.split(":").filter(Boolean);
  if (colonParts.length > 1) {
    candidates.push(colonParts[0] ?? "", colonParts[colonParts.length - 1] ?? "");
  }
  return candidates.some(
    (candidate) =>
      REASONING_CONTENT_REPLAY_MODEL_IDS.has(candidate) ||
      REASONING_CONTENT_REPLAY_MODEL_IDS.has(stripReasoningContentReplayTierSuffix(candidate)),
  );
}

export function observesStreamedReasoning(model: object | undefined): boolean {
  return (
    model !== undefined &&
    "reasoningSource" in model &&
    model.reasoningSource === "default" &&
    !("reasoning" in model && model.reasoning === true)
  );
}

const MAX_REJECTED_REASONING_ECHOES = 256;
const rejectedReasoningEchoes = new Set<string>();
const ECHOED_REASONING_FIELDS = new Set(["reasoning", "reasoning_content", "reasoning_text"]);
const UNSUPPORTED =
  "(?:unsupported|not supported|unknown|unrecognized|unexpected|not allowed|not permitted|not recognized)";

export function isEchoedReasoningField(name: unknown): boolean {
  return typeof name === "string" && ECHOED_REASONING_FIELDS.has(name);
}

function assistantMessages(messages: readonly unknown[]): Record<string, unknown>[] {
  return messages.filter(
    (message): message is Record<string, unknown> =>
      isRecord(message) && message.role === "assistant",
  );
}

export function findEchoedReasoningFields(messages: readonly unknown[]): string[] {
  const keys = assistantMessages(messages).flatMap((message) =>
    Object.entries(message).flatMap(([key, value]) =>
      isEchoedReasoningField(key) && typeof value === "string" ? [key] : [],
    ),
  );
  return [...new Set(keys)];
}

export function reasoningEchoRejected(key: string | undefined, record = false): boolean {
  if (key !== undefined && record) {
    rejectedReasoningEchoes.add(key);
    if (rejectedReasoningEchoes.size > MAX_REJECTED_REASONING_ECHOES) {
      const oldest = rejectedReasoningEchoes.values().next().value;
      if (oldest !== undefined) {
        rejectedReasoningEchoes.delete(oldest);
      }
    }
  }
  return key !== undefined && rejectedReasoningEchoes.has(key);
}

export function findRejectedReasoningField(
  error: unknown,
  fields: readonly string[],
): string | undefined {
  if (!isRecord(error) || error.status !== 400 || typeof error.message !== "string") {
    return undefined;
  }
  const { message, param, code } = error;
  if (/required|missing|invalid value|must be/i.test(message)) {
    return undefined;
  }
  const named = fields.filter((field) => {
    // Providers may spell the separate reasoning_effort option as "reasoning effort".
    const at = `(?<![\\w.-])(?:messages(?:\\.\\d+|\\[\\d+\\])\\.)?${field}(?![\\w-]|\\.[\\w[]|\\s+efforts?\\b)['"\`]?`;
    return typeof param === "string"
      ? new RegExp(UNSUPPORTED, "i").test(`${message} ${String(code)}`) &&
          new RegExp(`^(?:messages(?:\\.\\d+|\\[\\d+\\])\\.)?${field}$`).test(param)
      : new RegExp(
          `${UNSUPPORTED}(?:\\s+(?:parameter|field|property|argument|key|input)s?)?\\s*:?\\s*['"\`]?${at}|${at}(?:\\s+(?:is|are)\\s+${UNSUPPORTED}|\\s*:\\s*extra (?:inputs?|fields?) (?:is|are) not permitted)`,
          "i",
        ).test(message);
  });
  return named.length === 1 ? named[0] : undefined;
}

export function deleteReasoningField(messages: readonly unknown[], field: string): void {
  for (const message of assistantMessages(messages)) {
    Reflect.deleteProperty(message, field);
  }
}
