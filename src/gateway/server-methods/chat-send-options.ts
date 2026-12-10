import type { SessionGoalOperation } from "../../config/sessions/goals-operations.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { ProviderReviewAcknowledgment } from "../../sessions/provider-review.js";
import type { createGatewayChatUserTurnController } from "./chat-user-turn-recorder.js";

export type ChatSendInternalOptions = {
  providerReviewAcknowledgment?: ProviderReviewAcknowledgment;
  goalResume?: SessionGoalOperation & { action: "resume" };
  trustedSystemInput?: boolean;
  parentSourceOnly?: boolean;
  /** Source-authorized literal human input, restricted to this exact live backend. */
  activeSteer?: { runId: string; profileId: string };
  /** The creation owner has validated an agent-authored opening turn and its source authority. */
  stageCreatedInput?: true;
  transcript?: Parameters<typeof createGatewayChatUserTurnController>[0]["transcript"];
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  toolsAllow?: string[];
  /** A trusted caller can require a saved artifact before reporting a completed run. */
  readCompletionError?: () => Promise<string | undefined>;
  deferWorkspaceBootstrap?: true;
  /** Only the Control UI Add owner may admit this tool-enabled setup continuation. */
  templateSetup?: true;
  beforeDispatch?: (params: {
    runId: string;
    assertCurrent: () => void;
    assertWorkAdmissionCurrent: () => void;
  }) => Promise<void | (() => void)>;
};
