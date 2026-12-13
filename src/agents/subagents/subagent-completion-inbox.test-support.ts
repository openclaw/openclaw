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
        for (const row of rows) {
          // SAFETY: completion rows carry the payload their kernel wrote.
          await completionDelivery(row.payload as SubagentCompletionInboxPayload);
        }
        return [{ ids: rows.map((row) => row.id), state: "delivered" }];
      }),
  };
}
