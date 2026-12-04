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
import type { CodexNativeSubagentDeliveryReceipts } from "./native-subagent-delivery-receipts.js";
import type { CodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import type {
  CodexNativeSubagentCompletion,
  CodexNativeSubagentNotification,
} from "./native-subagent-notification.js";
import type { CodexNativeSubagentAssignmentStore } from "./native-subagent-pending-assignments.js";
import type {
  CodexNativeSubagentSubmission,
  CodexNativeSubagentSubmissionAcknowledgement,
  CodexNativeSubagentSubmissionStore,
} from "./native-subagent-submission.js";
import type { CodexThread, CodexTurn } from "./protocol.js";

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
  returnsSubmissionId?: boolean;
  signal?: AbortSignal;
  readQualification: (threadId: string) => CodexInferenceThreadQualification | undefined;
  assertCurrent: () => void;
};

export type ParentOwner = {
  spawnCalls?: WeakMap<ChildState, string>;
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
  nativeReviewRequirement?: { required: boolean };
  claimDirectChild?: (threadId: string) => (() => void) | undefined;
  rejectPendingDirectChild?: (threadId: string, reason: string) => void;
  onDirectChildAccepted?: () => void;
};

/** A native child whose completion still resumes its requester, in the host's pending-child shape. */
export type NativePendingChild = {
  runId: string;
  childSessionKey: string;
  label?: string;
  state: "running" | "completing";
  wakeArmed: false;
};

export type ParentRegistrationHandle = {
  holdInitialWait: (turnId: string) =>
    | (Disposable & {
        read: (
          turn: CodexTurn,
          readChild: (id: string, assertCurrent: () => void) => Promise<CodexThread>,
        ) => Promise<() => void>;
      })
    | undefined;
  ready: Promise<void>;
  observeSubmissionAcknowledgement: (
    receipt: CodexNativeSubagentSubmissionAcknowledgement,
    assertCurrent: () => void,
  ) => Promise<void>;
  bindTurn: (turnId: string, mapping?: NativeModelMapping) => void;
  /** Unsettled children of this requester's parent threads, including earlier turns'. */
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
        modelSource?: NativeModelSourceCustody;
        modelOwner?: ParentOwner;
        /** V1 receipts name model work independently of legacy tool association. */
        modelSourceTurnId?: string;
        modelSourceConsumed?: true;
        /** Unqualified native input cannot borrow a turn from legacy receipt pairing. */
        modelSourceRequiresInference?: true;
        completionCustody?: AgentHarnessCompletionCustody;
      }
  );
export type ParentState = {
  parentThreadId: string;
  nativeLoad?: { loaded: boolean };
  // Retirement sees pending captures, but notifications cannot admit their work.
  preparing?: true;
  pendingRegistrations?: Set<ParentOwner>;
  // Overlapping runs share this parent; the last owner releases it only after
  // detached children finish recovery and delivery.
  owners: Map<symbol, ParentOwner>;
  modelSourceReferences?: number;
  modelSourceWaiters?: Set<() => void>;
  completedModelTurnsBeforeBinding?: Set<string>;
  // turn/started can precede bindTurn; retain receipt ownership until the
  // foreground run has finalized its reply and releases this registration.
  turnIds: Set<string>;
  deliveryReceipts: CodexNativeSubagentDeliveryReceipts;
  requesterSessionKey?: string;
  requesterStorePath?: string;
  completionScope?: AgentHarnessCompletionScope;
  historyOwner?: CodexNativeSubagentHistoryOwner;
  agentId?: string;
  submissionStore?: CodexNativeSubagentSubmissionStore;
  assignmentStore?: CodexNativeSubagentAssignmentStore;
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
  // Interruption releases execution admission, but explicit Stop still owes process cleanup.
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
  expectedSubmissionId?: string;
  activityWait?: { itemId: string; wait: NativeExecutionWait };
  activityObserved?: true;
  recoveryAttempt: number;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  recoveryInFlight?: Promise<boolean>;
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

export type SubmissionCustody = {
  completionCustody?: AgentHarnessCompletionCustody;
  receipt: CodexNativeSubagentSubmission;
  observedEnd?: "completed" | "failed";
  owner?: ParentOwner;
  release: () => void;
  recorded: Promise<void>;
  phase: "captured" | "detached" | "promoting" | "settled";
  promotedChild?: ChildState;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
};

export type KnownChild = {
  preInputTurnId?: string | null;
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
  waitReceipt?: CodexNativeSubagentNotification["receipts"][number];
  parentThreadId?: string;
  agentPath?: string;
  nativeTurnId?: string;
  nativeTurnState?: NativeTurnState;
  observedPendingTurns: NativeTurnObservation[];
  completion?: RecoveredCompletion;
  fallbackCompletion?: RecoveredCompletion;
  resumable: boolean;
  threadState: "unavailable" | "active" | "system_error" | "other";
};

export type NativeDescendantCancellation = Parameters<DescendantCancellation>[0] & {
  parentThreadId: string;
  /** Optional native binding guard; persistence compares the row inside its own mutation. */
  assertBindingCurrent?: () => void;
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
  hasObservationBacking?: (parentThreadId: string, childThreadId: string) => boolean;
  claimChildThread?: (threadId: string) => Promise<unknown>;
  retainChildThread?: (threadId: string) => Promise<unknown>;
  releaseChildThread?: (threadId: string) => Promise<unknown>;
  captureChildThreadForget?: (threadId: string) => Promise<(() => void) | undefined>;
};

export type NativeDescendantCancellationResult = Awaited<
  ReturnType<Parameters<Parameters<DescendantCancellation>[1]>[0]>
>;
