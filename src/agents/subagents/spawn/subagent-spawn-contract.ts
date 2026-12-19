import type { CyberAccessProgram } from "../../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import type { ContinuationSpawnFailurePhase } from "../../../shared/continuation-run-key.js";
import type { FastMode } from "../../../shared/fast-mode.js";
import type { SpawnRequesterConversationSource } from "../../spawn-requester-origin.js";
import type { SpawnedToolContext } from "../../spawned-context.js";
import type { SpawnResolvedAuth } from "./subagent-spawn-billing-route.js";
import type {
  SpawnSubagentContextMode,
  SpawnSubagentMode,
  SpawnSubagentSandboxMode,
} from "./subagent-spawn.types.js";

type SpawnSubagentAdmissionBoundary =
  | "child-session"
  | "gateway-dispatch"
  | "registry-acceptance"
  | "lifecycle-publication"
  | "final-acceptance";

export type SpawnSubagentAdmissionAuthority = {
  signal: AbortSignal;
  source: {
    ownerSessionKey: string;
    flowId?: string;
    expectedRevision?: number;
  };
  assertCurrent(
    boundary: SpawnSubagentAdmissionBoundary,
    source?: { flowId?: string; expectedRevision?: number; task: string } | null,
  ): void;
};

export class SpawnSubagentAdmissionCancelledError extends Error {
  readonly code = "CONTINUATION_DELEGATE_ADMISSION_CANCELLED";

  constructor(message: string) {
    super(message);
    this.name = "SpawnSubagentAdmissionCancelledError";
  }
}

export function isSpawnSubagentAdmissionCancelledError(
  error: unknown,
): error is SpawnSubagentAdmissionCancelledError {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "CONTINUATION_DELEGATE_ADMISSION_CANCELLED"
  );
}

export type SpawnSubagentParams = {
  task: string;
  label?: string;
  agentId?: string;
  model?: string;
  taskName?: string;
  thinking?: string;
  fastMode?: FastMode;
  cyberAccessProgram?: CyberAccessProgram;
  collect?: boolean;
  outputSchema?: Record<string, unknown>;
  groupId?: string;
  swarmLaunchReplayKey?: string;
  swarmLaunchRequestFingerprint?: string;
  cwd?: string;
  projectId?: string;
  worktree?: boolean;
  worktreeName?: string;
  worktreeBaseRef?: string;
  runTimeoutSeconds?: number;
  thread?: boolean;
  mode?: SpawnSubagentMode;
  cleanup?: "delete" | "keep";
  sandbox?: SpawnSubagentSandboxMode;
  context?: SpawnSubagentContextMode;
  lightContext?: boolean;
  blind?: boolean;
  expectsCompletionMessage?: boolean;
  completionTarget?: "parent";
  attachments?: Array<{
    name: string;
    content: string;
    encoding?: "utf8" | "base64";
    mimeType?: string;
  }>;
  attachMountPath?: string;
};

export type SpawnSubagentContext = SpawnedToolContext &
  SpawnRequesterConversationSource & {
    onSpawnEffectsStart?: () => void;
    agentSessionKey?: string;
    senderIsOwner?: boolean;
    expectedParentSessionId?: string;
    requesterTurnRunId?: string;
    nativePluginOwner?: import("../registry/subagent-registry.types.js").SubagentRunRecord["nativePluginOwner"];
    subagentProfile?: import("../../../plugins/subagent-profile.types.js").RegisteredSubagentProfile;
    completionOwnerKey?: string;
    /** Chain ID being assigned to the requester by a first-hop dispatch, to be persisted on acceptance. */
    plannedRequesterChainId?: string;
    sandboxed?: boolean;
    agentChannel?: string;
    agentAccountId?: string;
    currentMessageId?: string | number;
    requesterAgentIdOverride?: string;
    requesterRunId?: string;
    continuationDelegateAdmission?: SpawnSubagentAdmissionAuthority;
    assertActive?: SessionSourceAssertion;
    signal?: AbortSignal;
  };

export type SpawnSubagentResult = {
  childSessionKey?: string;
  sessionKey?: string;
  runId?: string;
  mode?: SpawnSubagentMode;
  taskName?: string;
  label?: string;
  groupId?: string;
  expectsCompletionMessage?: boolean;
  completionTarget?: "parent";
  note?: string;
  resolvedModel?: string;
  resolvedProvider?: string;
  resolvedRuntime?: string;
  resolvedAuth?: SpawnResolvedAuth;
  resolvedAuthProfile?: string;
  modelApplied?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  error?: string;
  /**
   * Pipeline phase that failed, reported only to launch-keyed continuation spawns. Only an
   * `initialize` failure proves the Gateway never saw the run.
   */
  failurePhase?: ContinuationSpawnFailurePhase;
  /** Removes and terminates this exact accepted run if its source handoff loses authority. */
  rollbackAccepted?: () => Promise<void>;
  /**
   * Continuation delegate callers own final acceptance: confirm at the last fallible
   * step. Only "refused" may lead to rollbackAccepted; "uncertain" converges forward.
   */
  confirmAccepted?: () => Promise<"confirmed" | "refused" | "uncertain">;
  /** Let go of an unconfirmed acceptance; the registry sweeper then fails it closed. */
  releaseAcceptanceHold?: () => void;
  /** The registry acknowledgement of acceptance was lost; a restart may cancel the child. */
  acceptance?: "uncertain";
  attachments?: {
    count: number;
    totalBytes: number;
    files: Array<{ name: string; bytes: number; sha256: string }>;
    relDir: string;
  };
} & (
  | { status: "accepted"; context: SpawnSubagentContextMode }
  | { status: "cancelled" | "forbidden" | "error"; context?: never }
);

export function rejectSubagentSpawnRequest(status: "error" | "forbidden", error: string) {
  return { ok: false as const, result: { status, error } satisfies SpawnSubagentResult };
}

export function buildSubagentSpawnFailureResult(params: {
  failure: { phase: "initialize" | "dispatch" | "register"; error: unknown; runId?: string };
  childSessionKey: string;
  childIdem: string;
  acceptedRunCleanupError?: string;
}): SpawnSubagentResult {
  const { phase, error, runId } = params.failure;
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "error";
  const spawnStatus =
    error && typeof error === "object" && "spawnStatus" in error ? error.spawnStatus : undefined;
  return {
    status: spawnStatus === "forbidden" ? "forbidden" : "error",
    error: [
      phase === "register" && spawnStatus !== "forbidden"
        ? `Failed to register subagent run: ${message}`
        : message,
      params.acceptedRunCleanupError,
    ]
      .filter(Boolean)
      .join(" "),
    childSessionKey: params.childSessionKey,
    ...(phase === "initialize" ? {} : { runId: runId ?? params.childIdem }),
  };
}
