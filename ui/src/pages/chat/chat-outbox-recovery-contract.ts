import type { SessionsListResult } from "../../api/types.ts";
import type { DurableComposerRecoveryEntry } from "../../lib/chat/composer-draft-store.runtime.ts";
import type { captureChatOutboxRecoveryDestination } from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import type { ChatOutboxRecoveryEntry } from "../../lib/chat/outbox-recovery.ts";

export type RecoveryEntry = ChatOutboxRecoveryEntry | DurableComposerRecoveryEntry;
export type RecoveryHost = Parameters<typeof captureChatOutboxRecoveryDestination>[0] &
  Required<
    Pick<
      Parameters<typeof captureChatOutboxRecoveryDestination>[0],
      "sessionKey" | "chatAttachments" | "chatQueue" | "chatMessages"
    >
  > & {
    settings: { gatewayUrl: string };
    sessionsResult?: SessionsListResult | null;
  };

export type RecoveryMutationContext = {
  entry: RecoveryEntry;
  operation: "restore" | "discard";
  host: RecoveryHost;
  owner: { gatewayOwner: string; recoveryScope: string };
  isCurrent: () => boolean;
  setError: (error: string) => void;
};

// Solid resumes each yield with its promise result, so retain Generator's input default.
export type RecoveryMutation = (
  host: RecoveryHost,
  owner: RecoveryMutationContext["owner"],
) => Generator<Promise<unknown>, "restored" | "discarded" | undefined>;
