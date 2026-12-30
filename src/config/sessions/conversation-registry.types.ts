import type { ChatType as ConversationKind } from "../../channels/chat-type.js";
import type { ConversationIdentity } from "./conversation-identity.js";
import type { ConversationRouteContext } from "./conversation-route-context.js";

export type ConversationRecord = {
  conversationRef: string;
  channel: string;
  accountId: string;
  kind: ConversationKind;
  peerId: string;
  target: string;
  parentConversationRef?: string;
  threadId?: string;
  nativeChannelId?: string;
  nativeDirectUserId?: string;
  label?: string;
  sessionId?: string;
  sessionKey?: string;
  role?: "participant" | "primary" | "related";
  observedFromSession?: true;
  importedThread?: true;
  /** Current delivery and primary lookups distinguish a confirmed default from an unknown owner. */
  threadOwnerId?: string | null;
  routeContext?: ConversationRouteContext;
  routeContextObserved?: true;
  firstSeenAt: number;
  lastSeenAt: number;
};

export type ConversationReadQuery = {
  channel?: string;
  deliveryAddress?: { accountId: string; targets: readonly string[]; threadId?: string };
  threadAddresses?: {
    accountId: string;
    threadIds: readonly string[];
    targets: readonly string[];
  };
  conversationRef?: string;
  conversationRefs?: readonly string[];
  limit?: number;
  primarySession?: { sessionId: string; sessionKey: string };
  currentBindingOnly?: boolean;
  currentSession?: { sessionKey: string; sessionId: string };
};

export type ConversationRegistration = {
  identities: readonly ConversationIdentity[];
  discoveredAt: number;
  query?: ConversationReadQuery;
  preserveExisting?: boolean;
};

export type ConversationRowsWorkerInput = {
  kind: "conversation-rows";
  database: { agentId: string; path: string };
  query: ConversationReadQuery;
  env: NodeJS.ProcessEnv;
};
