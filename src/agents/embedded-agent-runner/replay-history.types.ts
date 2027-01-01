import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type { ImageSanitizationLimits } from "../image-sanitization.js";
import type { TranscriptPolicy } from "../transcript-policy.types.js";

export type GenericReplayHistoryParams = {
  messages: AgentMessage[];
  /** The admitted user message of the turn being prepared, when history is read without it. */
  currentTurn?: AgentMessage;
  allowedToolNames?: Iterable<string>;
  policy: TranscriptPolicy;
  imageLimits: ImageSanitizationLimits;
  signedThinkingProvider: boolean;
  allowProviderOwnedThinkingReplay: boolean;
  isOpenAIResponsesApi: boolean;
  route: { provider?: string; api?: string | null; id?: string };
  preserveLatestAssistantThinking?: boolean;
};
