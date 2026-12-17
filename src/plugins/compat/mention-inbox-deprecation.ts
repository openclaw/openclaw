import { createPluginAsyncMethodDeprecationWarner } from "./session-transcript-preparation-deprecation.js";

export const warnMentionInboxDeprecation = createPluginAsyncMethodDeprecationWarner<
  "list" | "dismiss" | "recordCommittedInput" | "invalidate" | "validateRecipients"
>({
  prefix: "mentionInbox",
  family: "mention-inbox",
  compatibility:
    "validateRecipients still validates synchronously. Legacy recording defers work only during a managed transaction on the Inbox database connection. After the source message commits, await recordCommittedInputAsync. Synchronous list, dismiss and invalidate reject calls with migration guidance.",
});
