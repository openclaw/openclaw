import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { copyString } from "../../packages/agent-core/src/harness/utils/truncate.js";
import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { PluginHookCompactedMessage } from "../plugins/hook-types.js";

// Ids are opaque: drop an oversized value instead of truncating it into another identity.
const MAX_PROVENANCE_VALUE_CHARS = 512;

function readBoundedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_PROVENANCE_VALUE_CHARS ? copyString(trimmed) : undefined;
}

/** Who wrote one message that compaction folds into its summary; never its content. */
export function collectCompactedMessageProvenance(
  message: AgentMessage,
): PluginHookCompactedMessage {
  // Provenance and sender metadata are recorded only on user turns.
  if (message.role !== "user") {
    return { role: message.role };
  }
  const provenanceKind = readBoundedString(
    asOptionalRecord(Reflect.get(message, "provenance"))?.kind,
  );
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  const senderId = readBoundedString(metadata?.senderId);
  const senderIsOwner = metadata?.senderIsOwner;
  return {
    role: message.role,
    ...(provenanceKind ? { provenanceKind } : {}),
    ...(senderId ? { senderId } : {}),
    ...(typeof senderIsOwner === "boolean" ? { senderIsOwner } : {}),
  };
}
