import type { ChatType } from "../../channels/chat-type.js";
import type { SessionParticipantIdentity } from "./session-participant-identity.js";

export type MemorySessionTarget = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  /** Recorded owner of a plugin-managed transcript. */
  pluginOwnerId?: string;
  resolution: "live" | "archived" | "unresolved";
  hookExternalContentSource: string | null;
  channel: string | null;
  accountId: string | null;
  chatType: string | null;
  createdAt?: number;
  participants: SessionParticipantIdentity[];
};

export type MemorySessionSelectors = {
  agentId: string;
  storePath?: string;
  sessionIds?: readonly string[];
  hookSources?: readonly string[];
  channelScope?: { channel: string; chatType: ChatType };
  participants?: readonly string[];
  since?: string | number;
};
