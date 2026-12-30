import type { QueueMode } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type {
  ReplyDeliveryFactsObserver,
  ReplyDeliveryObserver,
} from "../../agents/reply-completion.js";
import type { SessionEntryCreationCommit } from "../../config/sessions/session-entry-creation.types.js";
import type { PrepareAssistantTranscriptMessage } from "../../config/sessions/transcript-assistant-delivery.js";
import type { SessionEntry, SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronCreatorAuthorityCapability } from "../../gateway/cron-creator-authority-grant.types.js";
import type { DashboardMessageReadAdmission } from "../../gateway/message-action-turn-capability.js";
import type { ExecRequestOwner } from "../../infra/exec-request-context.js";
import type { ExtractedFileImage } from "../../media-understanding/extracted-file-images.js";
import type { PluginCommandReplyOptions } from "../../plugins/plugin-command-dispatch-contract.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import type { ToolGrantOptions } from "../../shared/tool-grant.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { PreparedTtsPreferences } from "../../tts/tts-preferences.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";
import type { VerboseLevel } from "../thinking.shared.js";
import type { CommandSessionMetadataChange } from "./command-session-metadata.js";
import type { PreparedReplyConversation } from "./prompt-session-context.js";
import type { ProviderNoticeOptions } from "./provider-failure-payload.js";
import type { QueuedThreadStarter } from "./queue/types.js";
import type { ReplyCallbackCustodyBinding } from "./reply-callback-custody.js";
import type { ReplyOptionsWithOperationRunState } from "./reply-operation-run-state.js";
import type { ReplySourceBinding } from "./reply-source-binding.types.js";
import type {
  ScheduledSessionAutomation,
  SessionEventExecution,
} from "./session-event-contract.js";

export type ReplySessionBinding = {
  sessionKey?: string;
  sessionId: string;
  lifecycleRevision?: string;
  storePath?: string;
};

export type PendingContinuationSettlement = {
  settle: (statusDelivered: boolean) => Promise<void>;
};

export type ReplyRunVerbosity = {
  verboseLevelOverride?: VerboseLevel;
  resolvedVerboseLevel: VerboseLevel;
};

type InternalReplySessionOptions = {
  questionPromptsHidden?: boolean;
  turnAdoptionLifecycle?: GetReplyOptions["turnAdoptionLifecycle"] & {
    readQueuedEdit?: () => Promise<string | undefined>;
    queuedThreadStarter?: QueuedThreadStarter;
  };
  normalizeThinkingLevelOverride?: boolean;
  withCommandNativeSubagents?: <T>(
    binding: {
      agentId: string;
      sessionKey: string;
      entry: SessionEntry;
      storePath?: string;
      commandBody?: string;
    },
    run: (
      create:
        | import("../../plugins/runtime/native-subagent-context.js").NativeSubagentCommandFactory
        | undefined,
    ) => Promise<T>,
  ) => Promise<T>;
  awaitSessionDiffBaseline?: () => Promise<void>;
  modelOverride?: string;
  scheduledAutomation?: ScheduledSessionAutomation;
  replyExpectation?: "optional";
  internalEventExecution?: SessionEventExecution;
  /** Continuation (karmaterminal): the returns a wake hands this event turn, with their runs. */
  continuationInputDeliveries?: UserTurnInput["inputDeliveries"];
  /**
   * Continuation (karmaterminal): this work wake was refused, by admission or by a native thread
   * that stayed busy or held; it neither reached native work nor queued.
   */
  onWorkWakeRefused?: () => void;
  sessionPrincipalTurn?: boolean;
  queuedFollowupAbortSignal?: AbortSignal;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  assertChannelAuthority?: () => void;
  extractedFileImages?: ExtractedFileImage[];
  getProviderLoginConfig?: () => OpenClawConfig;
  replyConversation?: PreparedReplyConversation;
  preparedTtsPreferences?: PreparedTtsPreferences;
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  mediaNormalizationOwner?: "gateway";
  admittedSessionSettings?: Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">>;
  /** Mode of the narrower session whose request this turn runs; see decideSessionExecutionGrant. */
  senderPermissionMode?: SessionEntry["permissionMode"];
  cronCreatorAuthorityCapability?: CronCreatorAuthorityCapability;
  dashboardReadAdmission?: DashboardMessageReadAdmission;
  expectedExistingSessionId?: string;
  recordedSessionActivity?: { sessionId: string; sessionKey: string; at: number };
  /** Session whose delivery route this turn must keep (main DM owner pin; see channels/session). */
  pinnedMainDmRouteSessionKey?: string;
  expectedActiveReplyOperation?: ReplyOperation;
  newlyCreatedSessionId?: string;
  onDeliberateSilentTerminalReply?: () => void;
  onExecRequestOwnersCaptured?: (owners: readonly ExecRequestOwner[]) => void;
  progressCardVisibleInChat?: boolean;
  resolveReplyDelivery?: ReplyDeliveryObserver;
  resolveReplyDeliveryFacts?: ReplyDeliveryFactsObserver;
  cleanupBundleMcpOnRunEnd?: boolean;
  onPendingContinuation?: (settlement?: PendingContinuationSettlement) => void;
  bindSessionCreation?: SessionEventExecution["bindSessionCreation"];
  onDatabaseRegistration?: AgentDatabaseRequestExecutionSource["onRegistryChange"];
  onSessionCreated?: (created: SessionEntryCreationCommit) => void;
  adoptConcurrentSessionCreation?: () => Promise<void>;

  onRawLlmResponse?: (response: string) => void;
  onSessionPrepared?: (binding: ReplySessionBinding) => void;
  onTranscriptStartPreparation?: () => (() => void) | undefined;
  onSessionMetadataChanges?: (changes: CommandSessionMetadataChange[]) => void;
  onRunVerbosityResolved?: (settings: ReplyRunVerbosity) => void;
  pinExpectedExistingSession?: boolean;
  requestedSessionId?: string;
  resumeRequestedSession?: boolean;
  sessionPromptSourceReplyDeliveryMode?: GetReplyOptions["sourceReplyDeliveryMode"];
  queueModeOverride?: QueueMode;
  replyOperation?: ReplyOperation;
  /** Effective outbound channel selected by dispatch, not inferred from the incoming message. */
  providerNoticeDeliveryChannel?: string;
  /** Recovery facts for this input, captured by the immediate reply owner before finalization. */
  providerNotice?: ProviderNoticeOptions;
  onReplyOperationAdmitted?: (operation: ReplyOperation) => void;
  onReplyOperationOwned?: (operation: ReplyOperation) => boolean | void;
  skillOverrides?: SessionToolOverrides["skills"];
  skillLibraryAuthoring?: import("../../skills/library/authoring.js").SkillLibraryAuthoringCapability;
};

export type InternalGetReplyOptions = GetReplyOptions &
  ToolGrantOptions &
  PluginCommandReplyOptions &
  InternalReplySessionOptions &
  ReplyOptionsWithOperationRunState &
  ReplySourceBinding &
  ReplyCallbackCustodyBinding;

export function prepareInternalGetReplyOptions(
  opts: GetReplyOptions | undefined,
  context?: MsgContext,
): InternalGetReplyOptions | undefined {
  const requester = context && getRequesterProfile(context)?.operatorAuthority;
  const channelAuthority =
    context &&
    ((requester && !("refusal" in requester) ? requester : undefined) ??
      getCommandOwnerAuthority(context)?.operatorAuthority);
  if (!opts && !channelAuthority) {
    return undefined;
  }
  const { operatorAuthority = channelAuthority, ...options }: InternalGetReplyOptions = opts ?? {};
  if (operatorAuthority !== undefined) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  return { ...options, operatorAuthority };
}

export function withExtractedFileImages(
  opts: InternalGetReplyOptions | undefined,
  extractedFileImages: ExtractedFileImage[] | undefined,
): InternalGetReplyOptions | undefined {
  if (!extractedFileImages || extractedFileImages.length === 0) {
    return opts;
  }
  return {
    ...opts,
    extractedFileImages: [...(opts?.extractedFileImages ?? []), ...extractedFileImages],
  };
}

export function shouldBridgePreambleEvents(opts: InternalGetReplyOptions | undefined): boolean {
  return opts?.commentaryProgressEnabled === true || opts?.progressPreambleEnabled === true;
}

type ReplyResolver<Options extends GetReplyOptions> = (
  ctx: MsgContext,
  opts?: Options,
  configOverride?: OpenClawConfig,
) => Promise<ReplyPayload | ReplyPayload[] | undefined>;

export type GetReplyFromConfig = ReplyResolver<GetReplyOptions>;
export type InternalGetReplyFromConfig = ReplyResolver<InternalGetReplyOptions>;
