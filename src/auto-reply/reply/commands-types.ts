import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { QueueMode } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ModelContextTokenProjection } from "../../agents/context-resolution.js";
import type { BlockReplyChunking } from "../../agents/embedded-agent-block-chunker.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import type { SessionEntry, SessionScope } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionMemoryTranscript } from "../../hooks/bundled/session-memory/capture.js";
import type { PluginCommandContext } from "../../plugins/types.js";
import type { ExplicitSkillSelection, SkillCommandSpec } from "../../skills/types.js";
import type { MsgContext } from "../templating.js";
import type {
  ElevatedLevel,
  ReasoningLevel,
  ThinkLevel,
  ThinkingCatalogEntry,
  VerboseLevel,
} from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import type { InlineDirectives } from "./directive-handling.parse.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { resolveElevatedPermissions } from "./reply-elevated.js";
import type { ReplyModelLevelResolver } from "./reply-model-levels.js";
import type { TypingController } from "./typing.js";

export type CommandContext = {
  surface: string;
  channel: string;
  channelId?: ChannelId;
  accountId?: string;
  ownerList: string[];
  senderIsOwner: boolean;
  isAuthorizedSender: boolean;
  assertAuthorizedCurrent?: () => void;
  senderId?: string;
  abortKey?: string;
  rawBodyNormalized: string;
  commandBodyNormalized: string;
  from?: string;
  to?: string;
  resetHookTriggered?: boolean;
  softResetTriggered?: boolean;
  softResetTail?: string;
};

export type HandleCommandsParams = {
  ctx: MsgContext;
  rootCtx?: MsgContext;
  renderMediaBody?: (body: string) => string;
  cfg: OpenClawConfig;
  command: CommandContext;
  agentId: string;
  agentDir?: string;
  directives: InlineDirectives;
  elevated: ReturnType<typeof resolveElevatedPermissions>;
  sessionEntry?: SessionEntry;
  initialSessionEntry?: SessionEntry;
  allowCreateSessionEntry?: boolean;
  previousSessionEntry?: SessionEntry;
  previousSessionMemory?: SessionMemoryTranscript;
  previousSessionResetMessages?: unknown[];
  sessionStore?: Record<string, SessionEntry>;
  sessionKey: string;
  runtimePolicySessionKey: string;
  storePath?: string;
  sessionScope?: SessionScope;
  workspaceDir: string;
  opts?: InternalGetReplyOptions;
  defaultGroupActivation: () => "always" | "mention";
  thinkingCatalog?: ThinkingCatalogEntry[];
  resolvedThinkLevel?: ThinkLevel;
  resolvedFastMode?: FastMode;
  resolvedVerboseLevel: VerboseLevel;
  resolvedReasoningLevel: ReasoningLevel;
  resolvedElevatedLevel?: ElevatedLevel;
  blockReplyChunking?: BlockReplyChunking;
  resolvedBlockStreamingBreak?: "text_end" | "message_end";
  resolveDefaultThinkingLevel: () => Promise<ThinkLevel | undefined>;
  provider: string;
  model: string | undefined;
  contextTokens: number;
  contextTokenProjection?: ModelContextTokenProjection;
  isGroup: boolean;
  skillCommands?: SkillCommandSpec[];
  loadSkillCommands?: () => Promise<SkillCommandSpec[]>;
  loadBundledSkillCommand?: (skillName: string) => Promise<SkillCommandSpec | undefined>;
  typing?: TypingController;
  commandInvocationSignal?: AbortSignal;
  compactionSessionEntry?: SessionEntry;
};

export type CommandDispatchParams = Omit<
  HandleCommandsParams,
  "resolvedThinkLevel" | "resolvedReasoningLevel"
> & { resolveModelLevels: ReplyModelLevelResolver };

export type CommandHandlerResult = {
  reply?: ReplyPayload;
  explicitSkillSelections?: ExplicitSkillSelection[];
  queueModeOverride?: QueueMode;
  sessionCompaction?: Awaited<
    ReturnType<NonNullable<NonNullable<PluginCommandContext["runtimeContext"]>["compactCurrent"]>>
  >;
  shouldContinue: boolean;
};

export type CommandHandler = (
  params: HandleCommandsParams,
  allowTextCommands: boolean,
) => Promise<CommandHandlerResult | null>;
