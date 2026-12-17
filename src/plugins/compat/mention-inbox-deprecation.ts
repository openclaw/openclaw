import { warnSessionPersistenceDeprecation } from "../../agents/sessions/session-persistence-deprecation.js";
import { pluginInstanceInvocation } from "../plugin-instance-invocation.js";

export function warnMentionInboxDeprecation(
  method: "list" | "dismiss" | "recordCommittedInput" | "invalidate" | "validateRecipients",
): void {
  const pluginId = pluginInstanceInvocation.getStore()?.instance.pluginId;
  warnSessionPersistenceDeprecation(`mentionInbox.${method}`, `mentionInbox.${method}Async`, {
    pluginId,
    family: "mention-inbox",
    compatibility:
      "validateRecipients still validates synchronously. Legacy recording defers work only during a managed transaction on the Inbox database connection. After the source message commits, await recordCommittedInputAsync. Synchronous list, dismiss and invalidate reject calls with migration guidance.",
  });
}
