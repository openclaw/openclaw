import type { ReplyToMode } from "../config/types.base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";

export type {
  ToolsEffectiveEntry as EffectiveToolInventoryEntry,
  ToolsEffectiveGroup as EffectiveToolInventoryGroup,
  ToolsEffectiveNotice as EffectiveToolInventoryNotice,
  ToolsEffectiveResult as EffectiveToolInventoryResult,
} from "../../packages/gateway-protocol/src/schema/tools-catalog.js";

export type ResolveEffectiveToolInventoryParams = {
  cfg: OpenClawConfig;
  conversationCapabilityProfile?: ResolvedConversationCapabilityProfile;
  sandboxToolPolicy?: SandboxToolPolicy;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  agentDir?: string;
  messageProvider?: string;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  accountId?: string | null;
  modelProvider?: string;
  modelId?: string;
  agentRuntime?: string;
  modelApi?: string | null;
  runtimeModel?: ProviderRuntimeModel;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  replyToMode?: ReplyToMode;
  webSearchEnabled?: boolean;
  githubPublicationAvailable?: boolean;
  sessionProjectMoveEligible?: boolean;
  modelHasVision?: boolean;
  requireExplicitMessageTarget?: boolean;
  disableMessageTool?: boolean;
};
