import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { ProviderReviewAcknowledgment } from "../../sessions/provider-review.js";
import type { createGatewayChatUserTurnController } from "./chat-user-turn-recorder.js";

export type ChatSendInternalOptions = {
  providerReviewAcknowledgment?: ProviderReviewAcknowledgment;
  goalContinuation?: true;
  trustedSystemInput?: boolean;
  activeSteer?: { runId: string; profileId: string };
  stageCreatedInput?: true;
  transcript?: Parameters<typeof createGatewayChatUserTurnController>[0]["transcript"];
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  toolsAllow?: string[];
  readCompletionError?: () => Promise<string | undefined>;
  deferWorkspaceBootstrap?: true;
  templateSetup?: true;
  beforeDispatch?: (params: {
    runId: string;
    assertCurrent: () => void;
    assertWorkAdmissionCurrent: () => void;
  }) => Promise<void | (() => void)>;
};
