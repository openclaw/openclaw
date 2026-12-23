import type { SessionActorMemoryConversationOwner } from "./session-actor-memory-conversation-contract.js";
import type { SessionActorMemoryState } from "./session-actor-memory-state.js";
import type { SessionActorPhaseBackend } from "./session-actor-phase.js";
import type { SessionLifecyclePatchEffects } from "./session-run-lifecycle-projection.js";

export type SessionActorMemoryStorageContext = {
  state: SessionActorMemoryState;
  archivedWorktree?: boolean;
  entryPatchEffects?: SessionLifecyclePatchEffects;
  readonly conversations: SessionActorMemoryConversationOwner;
  editConversations(): SessionActorMemoryConversationOwner;
  agentId: string;
  path: string;
  get(sessionKey: string): SessionActorMemoryState | undefined;
  entries(selection?: {
    keys?: ReadonlySet<string>;
    parents?: readonly string[];
  }): IterableIterator<[string, SessionActorMemoryState]>;
  edit(sessionKey: string): SessionActorMemoryState;
  remove(sessionKey: string): void;
  admit: SessionActorPhaseBackend["admit"];
  validateSources: SessionActorPhaseBackend["validateSources"];
};
