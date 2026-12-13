import { createHash, randomUUID } from "node:crypto";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { RememberInput } from "./remember-contract.js";
import { canonical } from "./storage-types.js";

/** Derive a stable UUIDv8 for a Knowledge publication with a host-supplied identity. */
export function publicationRequestId(key: string): string {
  const bytes = createHash("sha256").update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function deriveMemoryFlushRequestId(flushId: string, title: string): string {
  const normalized = title.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  return publicationRequestId(`knowledge-memory-flush\0${flushId}\0${normalized}`);
}

/** The host flush survives model-call redelivery. Each distinct input has its own receipt. */
export function rememberRequest(
  input: RememberInput,
  context: Extract<FeatureInvocationContext, { source: "tool" }>,
): { value: RememberInput; legacyFlushRequestId?: string } {
  if (input.requestId !== undefined) {
    return { value: input };
  }
  const flushId = context.tool.memoryFlush?.flushId;
  if (flushId) {
    return {
      value: {
        ...input,
        requestId: publicationRequestId(canonical(["knowledge-remember-flush", flushId, input])),
      },
      legacyFlushRequestId: deriveMemoryFlushRequestId(
        flushId,
        input.items.map((item) => item.text).join("\n"),
      ),
    };
  }
  return { value: { ...input, requestId: toolRequestId("remember", context) } };
}

export function toolRequestId(
  operation: "remember" | "create-claim",
  { tool, toolCallId }: Extract<FeatureInvocationContext, { source: "tool" }>,
): string {
  const binding = tool.toolBindings?.knowledge_remember;
  const logicalCall: unknown = typeof binding === "function" ? binding(toolCallId) : undefined;
  return publicationRequestId(
    JSON.stringify([
      `knowledge-${operation}-call`,
      tool.agentId,
      tool.sessionId ?? tool.sessionKey,
      tool.runId,
      typeof logicalCall === "string" ? logicalCall : toolCallId || randomUUID(),
    ]),
  );
}
