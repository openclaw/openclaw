import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import type { QueuedFollowupReplyDelivery } from "../get-reply-options.types.js";

// Callback custody follows source copies, independently of one-shot ingress adoption.
export const replyCallbackCustody = Symbol.for("openclaw.replyCallbackCustody");
export type ReplyCallbackCustodyBinding = {
  [replyCallbackCustody]?: { retain: () => () => void };
};

export function notifySourceReplyYield(source: QueuedFollowupReplyDelivery, runId: string): void {
  const report = (error: unknown) =>
    defaultRuntime.error?.(`source yield notification: ${formatErrorMessage(error)}`);
  try {
    const result: unknown = source.onYielded?.(runId);
    if (result) {
      void Promise.resolve(result).catch(report);
    }
  } catch (error) {
    report(error);
  }
}
