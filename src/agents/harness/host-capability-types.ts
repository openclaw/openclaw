import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import type {
  ApprovalDecision,
  ApprovalTerminalReason,
} from "../../../packages/gateway-protocol/src/schema/approvals.js";
import type { ImageContent } from "../../../packages/llm-core/src/types.js";
import type { AnyAgentTool } from "../tools/common.js";

export type AgentHarnessContextMedia = {
  text?: string;
  images: ImageContent[];
  hasImageAttachments?: boolean;
  imageOnly?: boolean;
};
export type AgentHarnessContextMediaRequest = { message: AgentMessage; maxChars: number };

export type AgentHarnessHostApprovalResult = Readonly<{
  decision: ApprovalDecision | null | undefined;
  terminalReason: ApprovalTerminalReason | null | undefined;
}>;

type AgentHarnessPreparedEnvironment = Readonly<{
  credentialScrubEnv: Readonly<Record<string, string>>;
  localIdentityEnv: Readonly<Record<string, string>>;
  localGitConfigParameters?: string;
  localProcessEnv?: Readonly<Record<string, string>>;
  localToolEnv?: Readonly<Record<string, string>>;
  localToolPathPrepend?: readonly string[];
  managedLocalIdentity: boolean;
  hostExecutionRequired?: true;
}>;

type AgentHarnessToolSurfaceOptions = Omit<
  NonNullable<
    Parameters<(typeof import("../agent-tools.js"))["createOpenClawCodingToolsAsync"]>[0]
  >,
  "operationalRunInstance"
>;

type AgentHarnessModelExecutionBinder = (
  model:
    | (import("@openclaw/model-catalog-core/model-catalog-refs").ProviderModelRef & {
        cyberAccessProgram?: import("../../../packages/gateway-protocol/src/schema/sessions-row.js").CyberAccessProgram;
      })
    | undefined,
) => Readonly<{ signal: AbortSignal; assertCurrent: () => void; release: () => void }> | undefined;

type AgentHarnessToolSurfaceBindingOptions = Readonly<{
  cwd?: string;
  nativeLocalExecution?: true;
}>;

export type AgentHarnessHostCapabilities = Readonly<{
  kind: "agent-harness-host-capability";
  version: 1;
  readOnly?: boolean;
  assertActive: () => void;
  prepareBoundedSeed?: (
    request: Readonly<{
      assertCurrent: () => void;
      signal?: AbortSignal;
      tokenBudget?: number;
    }>,
  ) => Promise<readonly AgentMessage[]>;
  /** Finds an ACP request's reply, else its prompt; without an ID, any entry an ACP turn saved. */
  findAcpRequest?: (requestId?: string, signal?: AbortSignal) => Promise<unknown>;
  prepareContinuationRetryCount?: (workspace: Readonly<{ cwd: string }>) => void;
  captureRequestCustody?: () =>
    | import("../../infra/exec-request-context.js").ExecRequestCustody
    | undefined;
  workspaceReadiness?: Readonly<{
    toolNames: readonly string[];
    waitUntilReady: () => Promise<void>;
  }>;
  assertNativeSubagentSpawnAllowed?: () => void;
  bindModelExecution?: AgentHarnessModelExecutionBinder;
  cyberAccessPrograms?: readonly import("../../../packages/gateway-protocol/src/schema/sessions-row.js").CyberAccessProgram[];
  retainSourceAuthority?: () =>
    | Readonly<{
        assertCurrent: () => void;
        signal?: AbortSignal;
        modelPolicyRequired?: boolean;
        modelPolicyConfigured?: boolean;
        sourceIdentity?: object;
        bindModelExecution?: AgentHarnessModelExecutionBinder;
        release: () => void;
      }>
    | undefined;
  reportOutputTokens?: (outputTokens: number, totalTokens?: number) => void;
  annotateCurrentUserTurn?: (
    annotation: import("../../sessions/user-turn-transcript.types.js").UserTurnTranscriptAnnotation,
  ) => Promise<void>;
  resolveInputAttachmentMedia?: () => Promise<
    readonly Readonly<import("../../media/media-facts.js").MediaFact>[]
  >;
  /** `turnOnly` marks channel recordings that later turns must not reuse. */
  prepareInputAudio?: () => Promise<readonly { mimeType: string; data: string; turnOnly?: true }[]>;
  prepareInputAttachments?: (request: {
    placement: "local-host";
    maxChars: number;
    turn?: Pick<
      import("../embedded-agent-runner/run/types.js").EmbeddedRunAttemptParams,
      "media" | "userTurnTranscriptRecorder"
    >;
    assertCurrent: () => void;
    signal?: AbortSignal;
  }) => Promise<string | undefined>;
  fitCurrentInput?: (request: {
    prompt: string;
    maxChars: number;
    stageAttachment?: import("./current-input-budget.js").StageCurrentInputAttachment;
  }) => Promise<string>;
  prepareContextMedia?: (
    request: AgentHarnessContextMediaRequest,
  ) => Promise<AgentHarnessContextMedia>;
  prepareReplyMedia?: (
    request: {
      assertCurrent?: () => void;
      signal?: AbortSignal;
    } & (
      | ({
          workspaceRoot?: string;
          readWorkspaceFile: (
            relativePath: string,
            options: { maxBytes: number; signal: AbortSignal },
          ) => Promise<Buffer>;
        } & (
          | {
              kind: "attempt";
              attempt: import("../embedded-agent-runner/run/attempt-result.js").EmbeddedRunAttemptWithReceiptEvidence;
            }
          | { kind: "payload"; payload: import("../../auto-reply/reply-payload.js").ReplyPayload }
        ))
      | {
          kind: "artifact";
          buffer: Buffer;
          fileName: string;
          assertCurrent: () => void;
        }
    ),
  ) => Promise<
    | {
        kind: "attempt";
        preparedMedia: import("../../auto-reply/reply/reply-media-paths.js").PreparedReplyMedia;
      }
    | { kind: "payload"; payload: import("../../auto-reply/reply-payload.js").ReplyPayload }
  >;
  trajectory?: Readonly<{
    recordEvent: (type: string, data?: Record<string, unknown>) => void;
    flush: () => Promise<void>;
  }>;
  preparedEnvironment?: () => AgentHarnessPreparedEnvironment;
  prepareLocalExecScratch?: (
    workspace: Readonly<{ cwd: string }>,
  ) => Promise<Readonly<Record<"TMPDIR" | "TMP" | "TEMP", string>>>;
  activeComputerContext?: () => string;
  bindToolSurface: (tools: AnyAgentTool[], options?: Readonly<{ cwd?: string }>) => AnyAgentTool[];
  /** @deprecated Await createToolSurfaceAsync for worker-backed exec policy. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  createToolSurface?: (
    options: AgentHarnessToolSurfaceOptions,
    bindingOptions?: AgentHarnessToolSurfaceBindingOptions,
  ) => AnyAgentTool[];
  createToolSurfaceAsync?: (
    options: AgentHarnessToolSurfaceOptions,
    bindingOptions?: AgentHarnessToolSurfaceBindingOptions,
  ) => Promise<AnyAgentTool[]>;
  openToolLoopback?: (
    options?: import("./host-tool-loopback.js").HarnessToolLoopbackOptions,
  ) => Promise<import("./host-tool-loopback.js").HarnessToolLoopback | undefined>;
  prepareMutableFileApproval?: (request: { command: string; cwd?: string }) => Promise<
    | {
        ok: true;
        requiresOneShot: boolean;
        revalidate: () => Promise<{ ok: true } | { ok: false; message: string }>;
      }
    | { ok: false; message: string }
  >;
  runBeforeToolCall: (
    request: Omit<
      Parameters<(typeof import("../agent-tools.before-tool-call.js"))["runBeforeToolCallHook"]>[0],
      "approvalMode" | "ctx"
    > & {
      approvalMode?: "request" | "defer";
      nativeOperation?: Readonly<{ cwd?: string }>;
    },
  ) => ReturnType<(typeof import("../agent-tools.before-tool-call.js"))["runBeforeToolCallHook"]>;
  recordNativeSkillUse?: (
    use: Readonly<{
      path: string;
      activation: "command" | "read";
      cwd?: string;
      toolName: string;
      toolCallId?: string;
    }>,
  ) => void;
  requestApproval: (request: {
    signal?: AbortSignal;
    title: string;
    description: string;
    detail?: string;
    reviewEvidence?: string;
    severity: "info" | "warning";
    toolName: string;
    toolCallId?: string;
    mcpTool?: { server: string; tool: string };
    isMcpToolApprovalActive?: () => boolean;
    allowedDecisions?: ApprovalDecision[];
    timeoutMs: number;
    transportTimeoutMs?: number;
  }) => Promise<{ id?: string; decision?: ApprovalDecision | null } | undefined>;
  waitForApproval: (request: {
    approvalId: string;
    timeoutMs: number;
    transportTimeoutMs?: number;
    signal?: AbortSignal;
  }) => Promise<AgentHarnessHostApprovalResult | undefined>;
}>;

export type HostToolSurfaceOptions = Parameters<
  NonNullable<AgentHarnessHostCapabilities["createToolSurfaceAsync"]>
>[0];
