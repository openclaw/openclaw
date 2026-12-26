import type { CyberAccessProgram } from "../../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import type { FastMode } from "../../../shared/fast-mode.js";
import type { SpawnRequesterConversationSource } from "../../spawn-requester-origin.js";
import type { SpawnedToolContext } from "../../spawned-context.js";
import type { SpawnResolvedAuth } from "./subagent-spawn-billing-route.js";
import type {
  SpawnSubagentContextMode,
  SpawnSubagentMode,
  SpawnSubagentSandboxMode,
} from "./subagent-spawn.types.js";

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
    sandboxed?: boolean;
    agentChannel?: string;
    agentAccountId?: string;
    currentMessageId?: string | number;
    requesterAgentIdOverride?: string;
    requesterRunId?: string;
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
  attachments?: {
    count: number;
    totalBytes: number;
    files: Array<{ name: string; bytes: number; sha256: string }>;
    relDir: string;
  };
} & (
  | { status: "accepted"; context: SpawnSubagentContextMode }
  | { status: "forbidden"; context?: never; workspacePolicy?: "inherit-only" }
  | { status: "error"; context?: never }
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
