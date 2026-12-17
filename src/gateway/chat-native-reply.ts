import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { cliNativeReplyKey } from "../agents/cli-runner/assistant-identity.js";
import type { AgentAssistantSourceReceipt } from "../infra/agent-events.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { SerializedJsonArray } from "./serialized-json.js";

export const nativeReplySource = Symbol("native reply source");

export type NativeReplySnapshot = {
  text: string;
  [nativeReplySource]?: AgentAssistantSourceReceipt["nativeReplies"];
};

export function nativeReplyPrefix(
  snapshot: NativeReplySnapshot,
  page: unknown[] | SerializedJsonArray,
) {
  const receipts = snapshot[nativeReplySource];
  if (!receipts || !snapshot.text) {
    return undefined;
  }
  let end = 0;
  const indices: number[] = [];
  const rows = page instanceof SerializedJsonArray ? page.materialize() : page;
  for (const [index, message] of rows.entries()) {
    const row = asOptionalRecord(message);
    const meta = asOptionalRecord(row?.["__openclaw"]);
    if (
      row?.role !== "assistant" ||
      meta?.importedFrom !== "claude-cli" ||
      typeof meta.externalId !== "string" ||
      typeof meta.cliSessionId !== "string"
    ) {
      continue;
    }
    const receipt = receipts.get(meta.externalId);
    if (
      !receipt ||
      receipt.key !==
        cliNativeReplyKey({ cliSessionId: meta.cliSessionId, externalId: meta.externalId }) ||
      receipt.end <= end ||
      receipt.end > snapshot.text.length
    ) {
      continue;
    }
    const text = extractAssistantPhaseText(message);
    if (text && snapshot.text.slice(end, receipt.end) === (end ? "\n\n" : "") + text) {
      indices.push(index);
      end = receipt.end;
    }
  }
  return indices.length
    ? {
        wire: {
          textFromMessage: indices.length === 1 ? indices[0] : indices,
          text: snapshot.text.slice(end),
        },
        source: undefined,
      }
    : undefined;
}
