import type { AgentMention, HumanMention } from "@openclaw/gateway-protocol";
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { ChatAppContextAttachment } from "../../packages/gateway-protocol/src/chat-app-context.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { ExternalReplyReference } from "../chat/external-reply.js";
import type { MessageClientSource } from "../chat/message-client-source.js";
import type { TranscriptSenderIdentity } from "../chat/sender-identity.js";
import type { AttachedChatWorkContext } from "../chat/work-context.js";
import type { MediaFactInput } from "../media/media-facts.js";
import type { SubagentCompletion } from "../shared/subagent-completion.js";
import type { InputProvenance } from "./input-provenance.js";
import type { ReplyRecipient } from "./reply-recipient.js";

export type PersistedUserTurnMediaInput = Pick<
  MediaFactInput,
  | "audioCaption"
  | "nativeAudio"
  | "audioUpload"
  | "contentType"
  | "durationMs"
  | "fileName"
  | "origin"
  | "height"
  | "hydrationSuppressed"
  | "messageId"
  | "path"
  | "sizeBytes"
  | "transcribed"
  | "url"
  | "width"
> & {
  kind?: string | null;
  workspaceDir?: string | null;
};

export type PersistedUserTurnMessage = Extract<AgentMessage, { role: "user" }> & {
  display?: false;
  excludeFromContext?: true;
  idempotencyKey?: string;
  provenance?: InputProvenance;
  __openclaw?: Record<string, unknown> & {
    humanMentions?: readonly HumanMention[];
    /** Explicit `@agent` selections; kept apart from human mentions and the mention inbox. */
    agentMentions?: readonly AgentMention[];
    /** Addressed to the selected people: no agent turn, and transparent to an active turn. */
    humanAddressed?: true;
    widgetPrompt?: true;
    replyRecipient?: ReplyRecipient;
    chatSendDelivery?: {
      deliver?: boolean;
      originatingChannel?: string;
      originatingTo?: string;
      originatingAccountId?: string;
      originatingThreadId?: string;
    };
    chatSendRuntime?: {
      recordingRevision?: string;
      thinking?: string;
      fastMode?: FastMode;
      fastAutoOnSeconds?: number;
      timeoutMs?: number;
    };
    requesterOrigin?: RequesterOrigin;
  };
};

export type UserTurnInput = Pick<PersistedUserTurnMessage, "display" | "excludeFromContext"> & {
  subagentCompletions?: readonly SubagentCompletion[];
  text?: string | null;
  appContext?: ChatAppContextAttachment[];
  workContext?: AttachedChatWorkContext;
  mentions?: readonly HumanMention[];
  /** Explicit agent selections bound to UTF-16 offsets in text. */
  agentMentions?: readonly AgentMention[];
  /** The selected people are the recipients; no agent turn runs for this input. */
  humanAddressed?: true;
  replyRecipient?: ReplyRecipient;
  suggestedBy?: { id: string; name?: string };
  media?: readonly PersistedUserTurnMediaInput[] | null;
  mediaImageLayout?: {
    slots: readonly {
      kind: "inline" | "offloaded";
      factIndex?: number;
    }[];
    suppressedFactIndexes?: readonly number[];
  } | null;
  timestamp?: number;
  idempotencyKey?: string;
  externalReply?: ExternalReplyReference;
  replyToId?: string;
  replyToPreview?: { text: string; senderLabel?: string | null } | null;
  senderIsOwner?: boolean;
  requesterOrigin?: RequesterOrigin;
  provenance?: InputProvenance;
  sender?: {
    id?: string | null;
    name?: string | null;
    username?: string | null;
    identity?: TranscriptSenderIdentity;
    forwarded?: boolean;
  } | null;
  transport?: {
    clients?: readonly MessageClientSource[];
    senderTimeZone?: string | null;
    channel?: string;
    conversationRef?: string;
    messageId?: string;
    messageIds?: readonly string[];
    replyToId?: string;
    threadId?: string;
  };
};
