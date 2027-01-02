import type {
  AgentHarnessCompletionCustody,
  AgentHarnessCompletionScope,
  captureAgentHarnessCompletionCustody,
  createAgentHarnessCompletionEventSink,
  deliverAgentHarnessCompletion,
  registerAgentHarnessCompletion,
} from "openclaw/plugin-sdk/agent-harness-completion";
import type {
  AgentHarness,
  EmbeddedRunAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexAppServerClient } from "./client.js";
import type { CodexInferenceThreadQualification } from "./inference-qualification.js";
import type { NativeSubagentAssignment } from "./native-subagent-assignment.js";
import type {
  CodexNativeSubagentDeliveryReceipts,
  NativeWaitGroup,
} from "./native-subagent-delivery-receipts.js";
import type { CodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import type { CodexNativeSubagentCompletion } from "./native-subagent-notification.js";
import type { CodexNativeSubagentAssignmentStore } from "./native-subagent-pending-assignments.js";
import type {
  CodexNativeSubagentSubmission,
  CodexNativeSubagentSubmissionAcknowledgement,
  CodexNativeSubagentSubmissionStore,
} from "./native-subagent-submission.js";
import type { CodexServerNotification } from "./protocol.js";

type DescendantCancellation = NonNullable<AgentHarness["withDescendantCancellation"]>;
type NativeRequestCustody = NonNullable<
  Parameters<Parameters<DescendantCancellation>[0]["acceptsRequest"]>[0]
>;

export type NativeSubagentMonitorRuntime = {
  deliverAgentHarnessCompletion: typeof deliverAgentHarnessCompletion;
  captureAgentHarnessCompletionCustody: typeof captureAgentHarnessCompletionCustody;
  createAgentHarnessCompletionEventSink: typeof createAgentHarnessCompletionEventSink;
};

export type NativeSubagentMonitorClient = Pick<
  CodexAppServerClient,
  "request" | "addNotificationHandler" | "addCloseHandler"
>;

export type NativeModelSource = NonNullable<
  ReturnType<NonNullable<EmbeddedRunAttemptParamsV2["hostCapabilities"]["retainSourceAuthority"]>>
>;
export type NativeModelBinding = NonNullable<
  ReturnType<NonNullable<NativeModelSource["bindModelExecution"]>>
>;
type NativeModelMapping = Readonly<{
  nativeModel: Readonly<{ provider: string; model: string }>;
  authorizedModel: Readonly<{ provider: string; model: string }>;
}>;
export type NativeModelSourceCapture = {
  source: NativeModelSource | undefined;
  readonly modelMapping?: NativeModelMapping;
  readonly nativeReviewRequired: boolean;
  recordNativeReviewRequirement: (required: boolean) => void;
  assertCurrent: () => void;
  cancel: () => void;
  release: () => void;
};
export type NativeModelSourceOwner = {
  readonly hasOperatorSource: boolean;
  capture: () => Pick<NativeModelSourceCapture, "source" | "assertCurrent" | "release">;
  release: () => void;
};
export type NativeModelSourceCustody = {
  owner: ParentOwner;
  assertCurrent: () => void;
  release: () => void;
};
export type NativeModelExecution = NativeModelSourceCustody & {
  executionOwner: ParentOwner;
  bindTurn: (turnId: string) => void;
};
export type NativeModelSourceRequest = {
  threadId: string;
  turnId: string;
  parentThreadId?: string;
  parentTurnId?: string;
  rootTurnId?: string;
  signal?: AbortSignal;
};
export type NativeModelInputRequest = {
  threadId: string;
  turnId: string;
  itemId: string;
  targetThreadId: string;
};
export type NativeModelToolInputRequest = Omit<NativeModelInputRequest, "targetThreadId"> & {
  target: string;
  signal?: AbortSignal;
  readQualification: (threadId: string) => CodexInferenceThreadQualification | undefined;
  assertCurrent: () => void;
};

export type CaptureNativeWaitDecisions = (
  threadId: string,
  turnId: string,
  waitCallId: string | undefined,
) =>
  | ((tracker: CodexNativeSubagentDeliveryReceipts, refresh: () => void) => NativeWaitGroup)
  | undefined;

export type ParentOwner = {
  requestCustody?: NativeRequestCustody;
  cancelChildProcesses?: (
    threadId: string,
    turnId: string,
    assertCurrent: () => void,
  ) => Promise<void>;
  requesterAgentId?: string;
  requesterSessionKey?: string;
  requesterTurnRunId?: string;
  requesterSessionId?: string;
  requesterLifecycleRevision?: string;
  descendantsCancelled?: true;
  registrationSettled?: Promise<void>;
  completionCustody?: AgentHarnessCompletionCustody;
  turnId?: string;
  modelSource?: NativeModelSourceOwner;
  modelMapping?: NativeModelMapping;
  configurationQualification?: CodexInferenceThreadQualification;
  nativeInputConfiguration?: true;
  unqualifiedModelExecution?: true;
  claimUnqualifiedModelBinding?: () => NativeModelBinding | undefined;
  interruptModelExecution?: (threadId: string, turnId: string) => void;
  modelExecutionCancelled?: true;
  modelExecutionSettled?: true;
  isTurnYielded?: () => boolean;
  captureNativeWaitDecisions?: CaptureNativeWaitDecisions;
  nativeReviewRequirement?: { required: boolean };
  claimDirectChild?: (threadId: string) => (() => void) | undefined;
  rejectPendingDirectChild?: (threadId: string, reason: string) => void;
  onDirectChildAccepted?: () => void;
};

export type NativePendingChild = {
  runId: string;
  childSessionKey: string;
  label?: string;
  state: "running" | "completing";
  wakeArmed: false;
};

export type ParentRegistrationHandle = {
  ready: Promise<void>;
  observeSubmissionAcknowledgement: (
    receipt: CodexNativeSubagentSubmissionAcknowledgement,
    assertCurrent: () => void,
  ) => Promise<void>;
  bindTurn: (turnId: string, mapping?: NativeModelMapping) => void;
  listPendingChildren: () => NativePendingChild[];
  unregister: () => Promise<void>;
};

export type DirectSpawnEvidence = {
  parentThreadId: string;
  childThreadId: string;
  nativeParentThreadId?: string;
  agentPath?: string;
};
export type NativeChildAdmissionEvidence = DirectSpawnEvidence &
  (
    | { kind: "spawn" }
    | {
        kind: "interaction";
        nativeTurnId?: string;
        itemId?: string;
        owner?: ParentOwner;
        admittedOwner?: ParentOwner;
        modelSource?: NativeModelSourceCustody | NativeModelExecution;
        modelOwner?: ParentOwner;
        modelSourceTurnId?: string;
        modelSourceConsumed?: true;
        modelSourceRequiresInference?: true;
        completionCustody?: AgentHarnessCompletionCustody;
      }
  );
export type ParentState = {
  parentThreadId: string;
  nativeLoad?: { loaded: boolean };
  preparing?: true;
  pendingRegistrations?: Set<ParentOwner>;
  owners: Map<symbol, ParentOwner>;
  modelSourceReferences?: number;
  modelSourceWaiters?: Set<() => void>;
  completedModelTurnsBeforeBinding?: Set<string>;
  turnIds: Set<string>;
  deliveryReceipts: CodexNativeSubagentDeliveryReceipts;
  requesterSessionKey?: string;
  requesterStorePath?: string;
  completionScope?: AgentHarnessCompletionScope;
  historyOwner?: CodexNativeSubagentHistoryOwner;
  agentId?: string;
  submissionStore?: CodexNativeSubagentSubmissionStore;
  assignmentStore?: CodexNativeSubagentAssignmentStore;
  restoredRunIds?: string[];
};

export type NativeSubagentsReadRequest = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  storePath: string;
  parentThreadId: string;
  historyOwner: CodexNativeSubagentHistoryOwner;
  assertCurrent(): void;
};

export type NativeSubagentsSnapshot = Awaited<
  ReturnType<NonNullable<AgentHarness["readNativeSubagents"]>>
>;

export type NativeExecutionWait = {
  kind: "approval" | "user_input" | "agent_messages" | "children";
  dependencies?: Array<{ runId: string }>;
  pendingCount?: number;
};

export type NativeTurnEnd = "completed" | "failed" | "interrupted";
export type NativeTurnState = "active" | NativeTurnEnd;
export type NativeTurnObservation = {
  turnId: string;
  state: NativeTurnState | undefined;
};

export type ChildState = NativeSubagentAssignment & {
  requestCustody?: NativeRequestCustody;
  cancelProcesses?: ParentOwner["cancelChildProcesses"];
  requesterTurnRunId?: string;
  cancellationRequested?: true;
  terminalHandling?: Promise<void>;
  completionCustody?: AgentHarnessCompletionCustody;
  emitEvent?: ReturnType<typeof createAgentHarnessCompletionEventSink>;
  deliveryReceipts: CodexNativeSubagentDeliveryReceipts;
  parentThreadId: string;
  nativeParentThreadId: string;
  readonly agentId?: string;
  readonly historyOwner?: CodexNativeSubagentHistoryOwner;
  nativeTurnState?: NativeTurnState;
  recoverInitialAssignment?: true;
  activityWait?: { itemId: string; wait: NativeExecutionWait };
  activityObserved?: true;
  recoveryAttempt: number;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  recoveryInFlight?: Promise<boolean>;
  interruptedSuccessorId?: string;
  terminal: boolean;
  fallbackCompletion?: RecoveredCompletion;
  pendingCompletion?: RecoveredCompletion;
  subscriptionClosed?: true;
  completionDelivery?: ReturnType<typeof registerAgentHarnessCompletion<RecoveredCompletion>>;
  settledWithoutCompletion: boolean;
  releaseDirectChild?: () => void;
  directOwner?: ParentOwner;
  modelExecution?: NativeModelExecution;
  cancelledModelTurnId?: string;
};

export type KnownChild = {
  nativeLoad?: { loaded: boolean };
  configurationQualification?: CodexInferenceThreadQualification;
  parent: ParentState;
  nativeParentThreadId: string;
  deliveryReceipts: CodexNativeSubagentDeliveryReceipts;
  assignment: NativeSubagentAssignment & { terminal: boolean; unanchored?: true };
  turnId?: string;
  observedTurns: Map<string, { awaitingInteraction?: true; state?: NativeTurnState }>;
  pendingTurns: Array<
    NativeTurnObservation & {
      admittedOwner?: ParentOwner;
      admittedSubmission?: CodexNativeSubagentSubmission;
      completion?: CodexServerNotification;
      completionSource?: "history";
      reconcilingInterruption?: true;
      cancelledModelTurnId?: string;
      modelSource?: NativeModelExecution;
      completionCustody?: AgentHarnessCompletionCustody;
    }
  >;
  agentPaths: Set<string>;
};

export type RecoveredCompletion = CodexNativeSubagentCompletion & {
  completedAt?: number;
};

export type ThreadRecovery = {
  parentThreadId?: string;
  awaitingTurn?: "history" | "submission" | "fork";
  precedingTurnIds?: ReadonlySet<string>;
  initialTurnId?: string;
  confirmedInitialTurnId?: string;
  forkedFromId?: string;
  interruptedTurnIds?: ReadonlySet<string>;
  priorInterruptions?: readonly string[];
  agentPath?: string;
  nativeTurnId?: string;
  nativeTurnState?: NativeTurnState;
  interruptedSuccessorId?: string;
  observedPendingTurns: NativeTurnObservation[];
  completion?: RecoveredCompletion;
  fallbackCompletion?: RecoveredCompletion;
  resumable: boolean;
  threadState: "unavailable" | "active" | "system_error" | "other";
};

export type NativeDescendantCancellation = Parameters<DescendantCancellation>[0] & {
  parentThreadId: string;
  assertBindingCurrent?: () => void;
};

export type NativeDescendantCancellationReservation = {
  params: NativeDescendantCancellation;
  accepted: boolean;
  lateAdmission: boolean;
};

export type MonitorOptions = {
  interruptChildAndWait?: (
    threadId: string,
    turnId: string,
    assertCurrent: () => void,
    timeoutMs: number,
  ) => Promise<boolean>;
  interruptModelExecution?: (threadId: string, turnId: string) => void;
  retainClient?: () => (() => void) | undefined;
  retainParentThread?: (threadId: string) => (() => void) | undefined;
  hasObservationBacking?: (
    parentThreadId: string,
    childThreadId: string,
    excludeOwnClaim?: boolean,
  ) => boolean;
  claimChildThread?: (threadId: string) => Promise<unknown>;
  retainChildThread?: (threadId: string) => Promise<unknown>;
  releaseChildThread?: (threadId: string) => Promise<unknown>;
  captureChildThreadForget?: (threadId: string) => Promise<(() => void) | undefined>;
};

export type NativeDescendantCancellationResult = Awaited<
  ReturnType<Parameters<Parameters<DescendantCancellation>[1]>[0]>
>;
