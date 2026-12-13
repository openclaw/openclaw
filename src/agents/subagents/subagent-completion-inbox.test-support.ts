import { vi } from "vitest";
import type * as SessionInbox from "../../sessions/session-inbox.js";
import type { SubagentCompletionInboxPayload } from "./subagent-completion-inbox.kernel.js";

/** Replaces requester delivery when it has an implementation; otherwise the real deliverer runs. */
export const completionDelivery = vi.fn<(payload: SubagentCompletionInboxPayload) => unknown>();

export function interceptSubagentCompletionDelivery(
  actual: typeof SessionInbox,
): typeof SessionInbox {
  return {
    ...actual,
    registerSessionInboxDeliverer: (kind, deliverer) =>
      actual.registerSessionInboxDeliverer(kind, async (rows) => {
        if (kind !== "subagent_completion" || !completionDelivery.getMockImplementation()) {
          return await deliverer(rows);
        }
        const { subagentRuns } = await import("./registry/subagent-registry-memory.js");
        for (const row of rows) {
          // SAFETY: completion rows carry the payload their kernel wrote.
          const payload = row.payload as SubagentCompletionInboxPayload;
          const entry = subagentRuns.get(payload.runId);
          const record = async () => {
            await completionDelivery(payload);
          };
          // Like the real deliverer, each completion runs under its own requester custody.
          await (entry
            ? subagentRuns.runWithCompletionBatchAuthority([entry], (authority) =>
                authority?.requesterOrigin || authority?.runtimePolicySessionKey
                  ? authority.runWithRequester(record)
                  : record(),
              )
            : record());
        }
        return [{ ids: rows.map((row) => row.id), state: "delivered" }];
      }),
  };
}
