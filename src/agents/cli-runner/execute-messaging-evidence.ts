import { sha256Hex } from "../../infra/crypto-digest.js";
import type { MessagingToolSend } from "../embedded-agent-messaging.types.js";
import { reduceMessagingToolArgs } from "./execute-event-retention.js";
import {
  CLI_MESSAGING_EVIDENCE_MAX_CALLS,
  extractCliMessagingContent,
} from "./execute-messaging.js";

export type PendingMessagingCall = {
  toolName: string;
  args: Record<string, unknown>;
  target?: MessagingToolSend;
  /**
   * The payload was released. Whatever this entry can still prove, it proves
   * from routing facts alone — so anything that would have been decided by
   * reading the arguments has to take its conservative branch.
   */
  argsReduced?: true;
};

export function createPendingMessagingCalls() {
  const calls = new Map<string, PendingMessagingCall>();
  const release = (toolCallId: string): PendingMessagingCall | undefined => {
    const pending = calls.get(toolCallId);
    if (!pending) {
      return undefined;
    }
    calls.delete(toolCallId);
    return pending;
  };
  return {
    get size(): number {
      return calls.size;
    },
    values: (): PendingMessagingCall[] => Array.from(calls.values()),
    release,
    admit(toolCallId: string, call: PendingMessagingCall): { evicted: boolean } {
      let evicted = false;
      if (calls.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
        const oldestToolCallId = calls.keys().next().value;
        if (oldestToolCallId !== undefined) {
          release(oldestToolCallId);
          evicted = true;
        }
      }
      calls.set(toolCallId, call);
      return { evicted };
    },
    reduce(toolCallId: string): void {
      const pending = calls.get(toolCallId);
      if (!pending || pending.argsReduced) {
        return;
      }
      const reduction = reduceMessagingToolArgs(pending.args);
      if (!reduction.reduced) {
        return;
      }
      const text = extractCliMessagingContent(pending.args, undefined).text;
      if (pending.target && text && !extractCliMessagingContent(reduction.args, undefined).text) {
        pending.target = { ...pending.target, textComparisonDigest: sha256Hex(text.trim()) };
      }
      pending.args = reduction.args;
      pending.argsReduced = true;
    },
  };
}
