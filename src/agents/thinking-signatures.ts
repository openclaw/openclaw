import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "./runtime/index.js";
import { sanitizeOpenAICompletionsToolSignature } from "./transcript-sanitize.js";

type ThoughtSignatureSanitizeOptions = {
  allowBase64Only?: boolean;
  includeCamelCase?: boolean;
  /**
   * Keep serialized `reasoning.encrypted` details, which Chat Completions routes replay as
   * `reasoning_details` rather than as a Gemini thought signature.
   */
  keepEncryptedReasoningDetails?: boolean;
};

function isBase64Signature(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    return false;
  }
  const isUrl = compact.includes("-") || compact.includes("_");
  try {
    const buf = Buffer.from(compact, isUrl ? "base64url" : "base64");
    if (buf.length === 0) {
      return false;
    }
    const encoded = buf.toString(isUrl ? "base64url" : "base64");
    const normalize = (input: string) => input.replace(/[=]+$/g, "");
    return normalize(encoded) === normalize(compact);
  } catch {
    return false;
  }
}

/**
 * Strips Claude-style thought_signature fields from content blocks.
 *
 * Gemini expects thought signatures as base64-encoded bytes, but Claude stores message ids
 * like "msg_abc123...". We only strip "msg_*" to preserve any provider-valid signatures.
 */
export function stripThoughtSignatures<T>(
  content: T,
  options?: ThoughtSignatureSanitizeOptions,
): T {
  if (!Array.isArray(content)) {
    return content;
  }
  const allowBase64Only = options?.allowBase64Only ?? false;
  const includeCamelCase = options?.includeCamelCase ?? false;
  const keepEncryptedReasoningDetails = options?.keepEncryptedReasoningDetails ?? false;
  const signatureKeys = ["thought_signature", ...(includeCamelCase ? ["thoughtSignature"] : [])];
  const shouldStripSignature = (value: unknown): boolean => {
    if (!allowBase64Only) {
      return typeof value === "string" && value.startsWith("msg_");
    }
    if (typeof value !== "string") {
      return true;
    }
    if (keepEncryptedReasoningDetails && sanitizeOpenAICompletionsToolSignature(value)) {
      return false;
    }
    return !isBase64Signature(value);
  };
  const sanitized = content.map((block) => {
    if (!block || typeof block !== "object") {
      return block;
    }
    const rec = asOptionalObjectRecord(block)!;
    const strippedKeys = signatureKeys.filter((key) => shouldStripSignature(rec[key]));
    if (strippedKeys.length === 0) {
      return block;
    }
    const next = { ...rec };
    for (const key of strippedKeys) {
      delete next[key];
    }
    return next;
  });
  // SAFETY: sanitization preserves the array and block shapes except for the targeted signature fields.
  return sanitized as T;
}

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

export function isAssistantMessageWithContent(message: AgentMessage): message is AssistantMessage {
  return (
    Boolean(message) &&
    typeof message === "object" &&
    message.role === "assistant" &&
    Array.isArray(message.content)
  );
}
