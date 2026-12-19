import { createHash, randomUUID } from "node:crypto";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { FinishConversationInput, RememberInput } from "./remember-contract.js";
import { digest } from "./scan-primitives.js";
import { canonical } from "./storage-types.js";

export function publicationRequestId(key: string): string {
  const bytes = createHash("sha256").update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function memoryVersion(
  vault: string,
  agent: string,
  rowPath: string,
  textSha256: string,
  createdAt: number,
  category: string,
) {
  const sha256 = digest(JSON.stringify([textSha256, createdAt, category]));
  const requestId = publicationRequestId(
    JSON.stringify(["lancedb", vault, agent, rowPath, sha256]),
  );
  return { path: rowPath, sha256, requestId };
}

export function deriveMemoryFlushRequestId(flushId: string, title: string): string {
  const normalized = title.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  return publicationRequestId(`knowledge-memory-flush\0${flushId}\0${normalized}`);
}

export function rememberRequest(
  input: RememberInput,
  context: Extract<FeatureInvocationContext, { source: "tool" }>,
): { value: RememberInput; legacyFlushRequestId?: string } {
  if (input.requestId !== undefined) {
    return { value: input };
  }
  const { tool, toolCallId } = context;
  const flushId = tool.memoryFlush?.flushId;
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
  const requestId = toolRequestId("remember", tool, toolCallId);
  return { value: { ...input, requestId } };
}

export function toolRequestId(
  operation: "remember" | "create-claim",
  tool: OpenClawPluginToolContext,
  toolCallId: string,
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

export type ConversationSourceWindow = {
  revision: string;
  start: number;
  end: number;
  complete: boolean;
  prefixHash: string;
  previousRequestId?: string;
};

export function conversationRequestId(
  vaultId: string,
  agentId: string,
  input: FinishConversationInput,
  window?: ConversationSourceWindow,
) {
  const source = canonical([
    "finishConversation",
    vaultId,
    agentId,
    input.sessionKey,
    input.through,
    ...(window ? [window.revision, window.start, window.end, window.complete] : []),
  ]);
  const hex = digest(source);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}
