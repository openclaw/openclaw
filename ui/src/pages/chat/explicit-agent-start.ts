import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import type { formatUiError } from "../../lib/format-error.ts";
import type { getChatHistoryLoadState, setChatError } from "./chat-history-state.ts";
import type { getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { getChatComposerState } from "./components/chat-composer-state.ts";
import type { ChatComposerFirstMessage } from "./components/chat-composer-types.ts";
import type { hasDirectSessionRun } from "./run-lifecycle.ts";

export type ExplicitAgentStartReaders = {
  history: typeof getChatHistoryLoadState;
  pending: typeof getChatPendingInputs;
  leaf: typeof resolveDisplayedLeafEntryId;
  directRun: typeof hasDirectSessionRun;
  composer: typeof getChatComposerState;
  setError: typeof setChatError;
  formatError: typeof formatUiError;
};

export type ExplicitAgentStartPane = {
  readonly state: ChatPageHost | undefined;
  readonly active: boolean;
  readonly presented: boolean;
  readonly presentationId: string;
  readonly chatState: {
    readonly composerDraft: ComposerDraftSource;
    readonly composerPersistence: { readonly restoring: Promise<void> };
    readonly attachmentReads: { readonly pendingReads: number };
  };
  awaitDomCommit: () => Promise<boolean>;
  readonly explicitAgentStartReaders: ExplicitAgentStartReaders;
};

export type AgentChatStart = ChatComposerFirstMessage & {
  sessionKey: string;
  client: GatewayBrowserClient;
  claimed: boolean;
  isCurrent: () => boolean;
  finish: () => void;
  resume: (pane: ExplicitAgentStartPane) => void;
  cancelFor: (state: ChatPageHost) => void;
};
