import type { ModelThinkingLevel, ToolResultMessage } from "@openclaw/llm-core/types";
import type { NormalizedUsage } from "../agents/usage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ContextEngineHostCapability } from "../context-engine/types.js";
import type { CliBackendTurnStatus } from "./cli-backend-turn-status.types.js";

type CliBackendNoOutputWatchdog = {
  noOutputTimeoutRatio?: number;
  minMs?: number;
  maxMs?: number;
};

export type CliBackendConfig = {
  command: string;
  args?: string[];
  output?: "json" | "text" | "jsonl";
  resumeOutput?: "json" | "text" | "jsonl";
  jsonlDialect?: "claude-stream-json" | "gemini-stream-json";
  liveSession?: "claude-stdio";
  input?: "arg" | "stdin";
  maxPromptArgChars?: number;
  env?: Record<string, string>;
  clearEnv?: string[];
  modelArg?: string;
  modelAliases?: Record<string, string>;
  sessionArgs?: string[];
  resumeArgs?: string[];
  forkArg?: string;
  resumeAtArg?: string;
  sessionMode?: "always" | "existing" | "none";
  sessionIdFields?: string[];
  systemPromptArg?: string;
  systemPromptFileArg?: string;
  systemPromptFileConfigArg?: string;
  systemPromptFileConfigKey?: string;
  systemPromptMode?: "append" | "replace";
  systemPromptWhen?: "first" | "always" | "never";
  imageArg?: string;
  imageMode?: "repeat" | "list";
  imagePathScope?: "temp" | "workspace";
  serialize?: boolean;
  reseedFromRawTranscriptWhenUncompacted?: boolean;
  freshSessionRecovery?: "replace-binding" | "invalidated-only";
  reliability?: {
    watchdog?: {
      fresh?: CliBackendNoOutputWatchdog;
      resume?: CliBackendNoOutputWatchdog;
    };
  };
};

export type PluginTextReplacement = {
  from: string | RegExp;
  to: string;
};

export type PluginTextTransforms = {
  input?: PluginTextReplacement[];
  output?: PluginTextReplacement[];
};

export type CliBundleMcpMode =
  | "claude-config-file"
  | "codex-config-overrides"
  | "gemini-system-settings";

export type CliBackendPrepareExecutionContext = {
  config?: OpenClawConfig;
  workspaceDir: string;
  agentDir?: string;
  provider: string;
  modelId: string;
  contextWindow?: string;
  contextTokenBudget?: number;
  thinkingLevel?: CliBackendThinkingLevel;
  authProfileId?: string;
  executionMode?: CliBackendExecutionMode;
  toolAvailability?: CliBackendToolAvailability;
  env?: Readonly<Record<string, string>>;
};

export type CliBackendPreparedExecution = {
  env?: Record<string, string>;
  clearEnv?: string[];
  beforeExecution?: () => Promise<void>;
  cleanup?: () => Promise<void>;
  toolAvailabilityEnforced?: true;
  singleUseSession?: boolean;
  /** @deprecated Use executeV2 to receive host-owned native worktree admission. */
  execute?: CliBackendExecute;
  executeV2?: CliBackendExecuteV2;
};

export type CliBackendThinkingLevel = ModelThinkingLevel | "adaptive";

export type CliBackendExecutionMode = "agent" | "side-question";

export type CliBackendToolAvailability = {
  native: readonly string[];
  discovery?: readonly string[];
  openClaw: readonly string[];
};

export type CliBackendToolPermissionRequest = {
  cwd?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

export type CliBackendToolPermissionResult =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string };

export type CliBackendUserInputOption = {
  label: string;
  description?: string;
};

export type CliBackendUserInputQuestion = {
  id: string;
  header: string;
  question: string;
  multiSelect?: boolean;
  isOther?: boolean;
  options?: readonly CliBackendUserInputOption[] | null;
};

export type CliBackendUserInputRequest = {
  toolName: string;
  questions: readonly CliBackendUserInputQuestion[];
  intro?: string;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

export type CliBackendUserInputResult =
  | { status: "answered"; answers: Record<string, string[]> }
  | { status: "cancelled"; message: string };

export type CliBackendLiveSessionCloseReason =
  | "idle"
  | "restart"
  | "abort"
  | "mcp-capture-rotation";

export type CliBackendLiveSessionHandle = {
  generation: string;
  fingerprint: string;
  isIdle(): boolean;
  holdIdleTimeout?(): () => void;
  close(reason: CliBackendLiveSessionCloseReason, error?: unknown): void;
  waitForExit(): Promise<void>;
};

export type CliBackendLiveSessionCapability = {
  fingerprint: string;
  current(): CliBackendLiveSessionHandle | undefined;
  restart(): Promise<void>;
  register(handle: CliBackendLiveSessionHandle): void;
  activate(handle: CliBackendLiveSessionHandle): void;
  markReady?(handle: CliBackendLiveSessionHandle): void;
  remove(handle: CliBackendLiveSessionHandle): void;
};

export type CliBackendMessageInjection = {
  isAvailable(): boolean;
  acceptsImages?: boolean;
  queueMessage(
    text: string,
    withCurrent: (submit: () => void) => Promise<void>,
    options?: Pick<CliBackendExecuteContext, "promptOrigin" | "promptContext"> & {
      images?: readonly CliBackendInputImage[];
      onInputWritten?: () => void;
    },
  ): Promise<void | { cliSessionId: string; externalId: string }>;
};

export type CliBackendInputImage = {
  data: string;
  mimeType: string;
};

export type CliBackendInputSessionStdin = {
  write: (data: string) => void;
  end: () => void;
};

export type CliBackendInputSession = {
  output?: CliBackendConfig["output"];
  args: (args: readonly string[]) => readonly string[];
  start: (io: {
    stdin: CliBackendInputSessionStdin;
    cwd: string;
    promptSubmitted: () => void;
    finished: () => void;
  }) => void;
  readStdout: (chunk: string) => string;
};

export type CliBackendTurnInterrupt = {
  interrupt(reason: "yield" | "source_reply"): Promise<void>;
};

export type CliBackendPromptContext = {
  prependContext?: string;
  appendContext?: string;
  forkInputImages?: readonly CliBackendInputImage[];
};

/** @deprecated Register executeV2 and accept CliBackendExecuteContextV2. */
export type CliBackendExecuteContext = {
  command: string;
  argv0?: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  images?: readonly CliBackendInputImage[];
  promptContext?: CliBackendPromptContext;
  promptOrigin?: "host";
  modelId: string;
  systemPrompt: string;
  sessionId?: string;
  useResume: boolean;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  timeoutMs: number;
  executionMode?: CliBackendExecutionMode;
  toolAvailability?: CliBackendToolAvailability;
  liveSession?: CliBackendLiveSessionCapability;
  registerMessageInjection?: (injection: CliBackendMessageInjection) => void;
  registerTurnInterrupt?: (interrupt: CliBackendTurnInterrupt) => void;
  registerTurnStatus?: (status: CliBackendTurnStatus) => void;
  requestToolPermission: (
    request: CliBackendToolPermissionRequest,
  ) => Promise<CliBackendToolPermissionResult>;
  requestUserInput: (request: CliBackendUserInputRequest) => Promise<CliBackendUserInputResult>;
};

export type CliBackendWorktreeCapability = Readonly<{
  create(request: {
    name: string;
    repository: string;
    signal?: AbortSignal;
  }): Promise<{ path: string }>;
  remove(request: { path: string; signal?: AbortSignal }): Promise<{ removed: boolean }>;
  bindMcpToolCall(request: {
    cwd: string;
    input: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
}>;

export type CliBackendExecuteContextV2 = CliBackendExecuteContext & {
  worktrees: CliBackendWorktreeCapability;
};

export type CliBackendExecuteV2 = (
  context: CliBackendExecuteContextV2,
) => AsyncIterable<Record<string, unknown>>;

/** @deprecated Register executeV2 and accept CliBackendExecuteContextV2. */
export type CliBackendExecute = (
  context: CliBackendExecuteContext,
) => AsyncIterable<Record<string, unknown>>;

export type CliBackendResolveExecutionArgsContext = Omit<
  CliBackendPrepareExecutionContext,
  "agentDir" | "contextWindow" | "contextTokenBudget" | "env"
> & {
  agentId?: string;
  fastMode?: boolean;
  hostOwnedTools?: readonly string[];
  useResume: boolean;
  controlOperation?: "compact";
  baseArgs: readonly string[];
};

export type CliBackendResolveExecutionArgs = (
  ctx: CliBackendResolveExecutionArgsContext,
) => readonly string[] | null | undefined;

type CliBackendResolveModelIdContext = {
  modelId: string;
  contextWindow?: string;
};

export type CliBackendJsonlUsage = Pick<
  NormalizedUsage,
  "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h" | "total"
>;

export type CliBackendParsedJsonlEvent =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "toolStart";
      toolCallId: string;
      name: string;
      args?: Record<string, unknown>;
    }
  | {
      kind: "toolResult";
      toolCallId: string;
      name?: string;
      isError?: boolean;
      result?: unknown;
    }
  | {
      kind: "result";
      text?: string;
      sessionId?: string;
      usage?: CliBackendJsonlUsage;
      errorText?: string;
    }
  | { kind: "sessionId"; sessionId: string };

export type CliBackendParseJsonlEventContext = {
  backendId: string;
  backend: Readonly<CliBackendConfig>;
};

export type CliBackendParseJsonlEvent = (
  line: string,
  ctx: CliBackendParseJsonlEventContext,
) => CliBackendParsedJsonlEvent | readonly CliBackendParsedJsonlEvent[] | null | undefined;

export type CliCompactionMeasurement = {
  trigger?: "auto" | "manual";
  tokensBefore?: number;
  tokensAfter?: number;
};

export type CliBackendParsedJsonlLifecycleEvent =
  | { kind: "compaction"; phase: "start" }
  | ({ kind: "compaction"; phase: "end"; completed: boolean } & CliCompactionMeasurement);

export type CliBackendParseJsonlLifecycleEvent = (
  line: string,
  ctx: CliBackendParseJsonlEventContext,
) =>
  | CliBackendParsedJsonlLifecycleEvent
  | readonly CliBackendParsedJsonlLifecycleEvent[]
  | null
  | undefined;

export type CliBackendAuthEpochMode = "combined" | "profile-only";

export type CliBackendNativeToolMode = "none" | "always-on" | "selectable";

export type CliBackendToolAvailabilityEnforcement = "execution-args" | "prepare-execution";

export type CliBackendSideQuestionToolMode = "disabled";

export type CliBackendForkHistoryTurn = {
  index: number;
  startedAt: number;
  completedAt: number;
};

export type CliBackendForkToolResult = Pick<
  ToolResultMessage,
  "toolCallId" | "toolName" | "isError" | "timestamp"
> & { text: string };

export type CliBackendVisitForkHistory = (
  context: {
    nativeId: string;
    env: Readonly<Record<string, string | undefined>>;
    turns: readonly CliBackendForkHistoryTurn[];
    abortSignal?: AbortSignal;
  },
  visit: (replyIndex: number, result: CliBackendForkToolResult) => void,
) => Promise<boolean>;

type CliBackendExactToolAvailabilityVersionPolicy = Readonly<{
  stableMinimum: string;
  prereleaseMinimums?: Readonly<Record<string, string>>;
}>;

export type CliBackendNormalizeConfigContext = {
  config?: OpenClawConfig;
  backendId: string;
  agentId?: string;
};

export type CliBackendRuntimeArtifactPolicy = Readonly<{
  kind: "bundled-package-tree";
  packageName: string;
  entrypoint: "command";
  exactToolAvailabilityVersionPolicy?: CliBackendExactToolAvailabilityVersionPolicy;
  nativeExecutableNames?: readonly string[];
}>;

type CliCompactionValidation =
  | { ok: true; compacted?: boolean; resumeCheckpointId?: string | null; reason?: string }
  | { ok: false; reason: string };

type CliBackendManualCompaction = Readonly<{
  buildPrompt: (customInstructions?: string) => string;
  input: "arg" | "stdin";
  systemPromptFileArg?: string;
  validateOutput: (rawOutput: string) => CliCompactionValidation;
  createJsonlValidator?: () => {
    observeLine: (line: string) => void;
    finish: () => CliCompactionValidation;
  };
}>;

type CliBackendPluginBase = {
  id: string;
  modelProvider?: string;
  config: CliBackendConfig;
  contextEngineHostCapabilities?: readonly ContextEngineHostCapability[];
  subscriptionAuthDispatch?: boolean;
  liveTest?: {
    defaultModelRef?: string;
    defaultImageProbe?: boolean;
    defaultMcpProbe?: boolean;
    docker?: {
      npmPackage?: string;
      binaryName?: string;
    };
  };
  runtimeArtifact?: CliBackendRuntimeArtifactPolicy;
  bundleMcp?: boolean;
  bundleMcpMode?: CliBundleMcpMode;
  normalizeConfig?: (
    config: CliBackendConfig,
    context?: CliBackendNormalizeConfigContext,
  ) => CliBackendConfig;
  transformSystemPrompt?: (ctx: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    provider: string;
    modelId: string;
    modelDisplay: string;
    agentId?: string;
    systemPrompt: string;
    openClawMcpToolNames?: readonly string[];
  }) => string | null | undefined;
  textTransforms?: PluginTextTransforms;
  defaultAuthProfileId?: string;
  authEpochMode?: CliBackendAuthEpochMode;
  autoSelectAuthProfile?: boolean;
  prepareExecution?: (
    ctx: CliBackendPrepareExecutionContext,
  ) =>
    | Promise<CliBackendPreparedExecution | null | undefined>
    | CliBackendPreparedExecution
    | null
    | undefined;
  visitForkHistory?: CliBackendVisitForkHistory;
  resolveExecutionArgs?: CliBackendResolveExecutionArgs;
  encodeInput?: (input: { prompt: string; images: readonly CliBackendInputImage[] }) =>
    | {
        stdin: string;
        args: readonly string[];
        output?: CliBackendConfig["output"];
      }
    | undefined;
  openInputSession?: (input: {
    prompt: string;
    images: readonly CliBackendInputImage[];
    cwd: string;
  }) => CliBackendInputSession | undefined;
  validateExecution?: (input: {
    command: string;
    leadingArgv: readonly string[];
    args?: readonly string[];
    cwd: string;
    env: Record<string, string | undefined>;
    abortSignal?: AbortSignal;
  }) => Promise<void>;
  resolveModelId?: (ctx: CliBackendResolveModelIdContext) => string;
  toolAvailabilityEnforcement?: CliBackendToolAvailabilityEnforcement;
  projectNativeToolAuthority?: (nativeTools: readonly string[]) => readonly string[];
  nativeToolSearch?: string;
  resolveManagedNativeTools?: (ctx: {
    config?: OpenClawConfig;
    agentId: string;
  }) => readonly string[];
  parseJsonlEvent?: CliBackendParseJsonlEvent;
  classifyErrorCode?: (message: string) => string | undefined;
  parseJsonlLifecycleEvent?: CliBackendParseJsonlLifecycleEvent;
  nativeToolMode?: CliBackendNativeToolMode;
  hostOwnedTools?: readonly string[];
  sideQuestionToolMode?: CliBackendSideQuestionToolMode;
};

type CliBackendNativeCompactionContract =
  | {
      ownsNativeCompaction: true;
      manualCompaction?: CliBackendManualCompaction;
    }
  | {
      ownsNativeCompaction?: boolean;
      manualCompaction?: never;
    };

export type CliBackendPlugin = CliBackendPluginBase & CliBackendNativeCompactionContract;
