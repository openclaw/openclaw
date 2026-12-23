import type { ConversationRecallContext } from "../agents/conversation-recall.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryProviderHandle } from "./memory-provider-runtime-types.js";

export type MemoryAudience =
  | { kind: "owner-private"; agentId: string; privateSession?: true }
  | {
      kind: "conversation";
      agentId: string;
      sessionKey: string;
      sessionId: string;
      privateSession?: true;
    };

export type MemoryCallerAuthority =
  | { kind: "operator"; scopes: readonly string[]; connId?: string }
  | {
      kind: "session";
      sessionKey: string;
      sandboxed: boolean;
      conversationRecall?: ConversationRecallContext;
      sessionId?: string;
      audience?: MemoryAudience;
      resolveUserMessageExcerpt?: (excerpt: string) => string | undefined;
    }
  | { kind: "host"; operation: string };

export type MemoryCallerContext = {
  authority: MemoryCallerAuthority;
  assertCurrent(): void;
  signal?: AbortSignal;
};

type MemoryBackendInfo = { id: string; name?: string };

export type MemoryBackendAccess = {
  list(): MemoryBackendInfo[];
  open(backendId: string): Promise<ActiveMemoryProviderResult>;
};

export type MemoryProviderOpenParams = {
  cfg: OpenClawConfig;
  agentId: string;
  context: MemoryCallerContext;
  purpose?: "default" | "status" | "cli";
  backends?: MemoryBackendAccess;
};
export type MemoryProviderOpenResult = {
  provider: MemoryProviderHandle | null;
  error?: string;
};
export type ActiveMemoryProviderResult = MemoryProviderOpenResult & {
  providerId?: string;
  adapter?: "native" | "legacy";
};
