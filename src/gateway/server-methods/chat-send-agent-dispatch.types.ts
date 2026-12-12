import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ReplyMessageInjectionAttempt } from "../../sessions/session-controller.contracts.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type { ChatRunTiming } from "../server-chat-state.js";
import type { prepareGatewaySkillLibraryTurn } from "../skill-library-authoring.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import type { PreparedChatSendAttachments } from "./chat-send-attachments.js";
import type { ChatSendDiagnostics } from "./chat-send-diagnostics.js";
import type { ChatSendExternalAuthorityAdmission } from "./chat-send-external-authority-contract.js";
import type { ChatSendReplyContextFields } from "./chat-send-reply-context.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { createChatSendSessionInitialization } from "./chat-send-session-binding.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import type { prepareChatSendUserTurn } from "./chat-send-user-turn.js";
import type { createGatewayChatUserTurnController } from "./chat-user-turn-recorder.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export type StartChatDispatchParams = {
  diagnostics: ChatSendDiagnostics;
  admissionStartedAt: number;
  admission: AdmittedChatSend;
  attachments: PreparedChatSendAttachments;
  client: GatewayRequestHandlerOptions["client"];
  context: GatewayRequestHandlerOptions["context"];
  toolsAllow?: string[];
  readCompletionError?: () => Promise<string | undefined>;
  deferWorkspaceBootstrap?: true;
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  skillLibrary: Parameters<typeof prepareGatewaySkillLibraryTurn>[0];
  cronCreatorAuthority: ReturnType<ChatSendExternalAuthorityAdmission["resolve"]>;
  assertDashboardReadCurrent?: () => void;
  getSessionInitializationOptions: ReturnType<typeof createChatSendSessionInitialization>;
  externalAuthorityAdmission: ChatSendExternalAuthorityAdmission | undefined;
  injection: {
    beginCapturedMessageInjection: () => Promise<ReplyMessageInjectionAttempt | undefined>;
    replyContextFieldsPromise: Promise<ChatSendReplyContextFields> | undefined;
  };
  titleEntry?: Pick<SessionEntry, "lifecycleRevision">;
  titleInput: Promise<PersistedUserTurnMessage>;
  request: NormalizedChatSendRequest;
  session: PreparedChatSendSession;
  timing: {
    chatSendAckedAtMs: number;
    chatSendTiming: ChatRunTiming | undefined;
  };
  turn: Awaited<ReturnType<typeof prepareChatSendUserTurn>>;
  userTurn: ReturnType<typeof createGatewayChatUserTurnController>;
};
