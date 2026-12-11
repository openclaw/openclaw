import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChatPaneStateOwner } from "./chat-pane-state-owner.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatComposerFirstMessage } from "./components/chat-composer-types.ts";
import type { ExplicitAgentStartReaders } from "./explicit-agent-start-action.ts";

export type ExplicitAgentStartPane = Pick<
  ChatPaneStateOwner,
  "context" | "state" | "active" | "presented" | "chatState" | "presentationId" | "awaitDomCommit"
> & {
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
