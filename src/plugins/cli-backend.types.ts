import type { ModelThinkingLevel } from "@openclaw/llm-core/types";
import type { NormalizedUsage } from "../agents/usage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ContextEngineHostCapability } from "../context-engine/types.js";
import type { CliBackendTurnStatus } from "./cli-backend-turn-status.types.js";

type CliBackendNoOutputWatchdog = {
  /** Fraction of overall timeout used when fixed timeout is not set. */
  noOutputTimeoutRatio?: number;
  minMs?: number;
  maxMs?: number;
};

/** Static command adapter owned by a CLI backend plugin registration. */
export type CliBackendConfig = {
  /** CLI command to execute (absolute path or on PATH). */
  command: string;
  /** Base args applied to every invocation. */
  args?: string[];
  /** Output parsing mode (default: json). */
  output?: "json" | "text" | "jsonl";
  resumeOutput?: "json" | "text" | "jsonl";
  /** JSONL event dialect for CLIs with provider-specific stream formats. */
  jsonlDialect?: "claude-stream-json" | "gemini-stream-json";
  liveSession?: "claude-stdio";
  /** Prompt input mode (default: arg). */
  input?: "arg" | "stdin";
  /** Max prompt length for arg mode (if exceeded, stdin is used). */
  maxPromptArgChars?: number;
  env?: Record<string, string>;
  clearEnv?: string[];
  modelArg?: string;
  /** Model aliases mapping (OpenClaw model id → CLI model id). */
  modelAliases?: Record<string, string>;
  /** Args used to pass a session id (use {sessionId} placeholder). */
  sessionArgs?: string[];
  /** Alternate args to use when resuming a session (use {sessionId} placeholder). */
  resumeArgs?: string[];
  /** Argument appended to one explicitly forked resume invocation. */
  forkArg?: string;
  /** Argument followed by an assistant checkpoint id to bound one resumed fork. */
  resumeAtArg?: string;
  sessionMode?: "always" | "existing" | "none";
  /** JSON fields to read session id from (in order). */
  sessionIdFields?: string[];
  systemPromptArg?: string;
  systemPromptFileArg?: string;
  /** Config override flag used to pass a system prompt file (e.g. -c). */
  systemPromptFileConfigArg?: string;
  systemPromptFileConfigKey?: string;
  systemPromptMode?: "append" | "replace";
  systemPromptWhen?: "first" | "always" | "never";
  imageArg?: string;
  imageMode?: "repeat" | "list";
  imagePathScope?: "temp" | "workspace";
  serialize?: boolean;
  /** Opt in to bounded raw transcript reseed before compaction for safe session resets. */
  reseedFromRawTranscriptWhenUncompacted?: boolean;
  /**
   * Controls fresh recovery after a recoverable resumed-session failure.
   *
   * Undefined and `replace-binding` preserve the legacy clear-and-reseed behavior.
   * `invalidated-only` retries fresh only when the failure proves the binding expired.
   */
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
  /** Rewrites applied to outbound prompt text before provider/CLI transport. */
  input?: PluginTextReplacement[];
  /** Rewrites applied to inbound assistant text before OpenClaw consumes it. */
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
  /** Effective catalog context-window option selected for this run. */
  contextWindow?: string;
  /** Effective OpenClaw context budget selected for this run. */
  contextTokenBudget?: number;
  /** Effective OpenClaw thinking level selected for this run. */
  thinkingLevel?: CliBackendThinkingLevel;
  authProfileId?: string;
  executionMode?: CliBackendExecutionMode;
  /** Exact runtime tool surface the backend must enforce for this run. */
  toolAvailability?: CliBackendToolAvailability;
  /** Core-prepared environment, including any bundled MCP settings path. */
  env?: Readonly<Record<string, string>>;
};

export type CliBackendPreparedExecution = {
  env?: Record<string, string>;
  clearEnv?: string[];
  /**
   * Backend-owned staging that must run after the core CLI queue admits the turn.
   * Use this for mutable per-profile CLI homes that the launched process also owns.
   */
  beforeExecution?: () => Promise<void>;
  cleanup?: () => Promise<void>;
  /** Positive acknowledgement for `prepare-execution` tool enforcement. */
  toolAvailabilityEnforced?: true;
  /** @deprecated Use executeV2 to receive host-owned native worktree admission. */
  execute?: CliBackendExecute;
  /** Plugin-owned transport with required host capabilities. */
  executeV2?: CliBackendExecuteV2;
};

export type CliBackendThinkingLevel = ModelThinkingLevel | "adaptive";

export type CliBackendExecutionMode = "agent" | "side-question";

/** Exact backend-native plus canonical OpenClaw tool surface for one CLI run. */
export type CliBackendToolAvailability = {
  native: readonly string[];
  /** Read-only native discovery of the already-authorized catalog; grants no execution authority. */
  discovery?: readonly string[];
  /** Canonical OpenClaw tool names served through the host-isolated transport. */
  openClaw: readonly string[];
};

/** Native action a plugin-owned runtime asks the admitted host run to authorize. */
export type CliBackendToolPermissionRequest = {
  /** Actual working directory reported by the native permission hook. */
  cwd?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

/** Host-owned native action decision; plugins never acquire approval authority. */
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

/** Structured operator input requested by a plugin-owned native runtime. */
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

/** Lifecycle reasons accepted by a plugin-owned reusable execution process. */
export type CliBackendLiveSessionCloseReason =
  | "idle"
  | "restart"
  | "abort"
  | "mcp-capture-rotation";

/** Plugin-owned process lifecycle registered with the generic host owner. */
export type CliBackendLiveSessionHandle = {
  generation: string;
  fingerprint: string;
  isIdle(): boolean;
  close(reason: CliBackendLiveSessionCloseReason, error?: unknown): void;
  waitForExit(): Promise<void>;
};

/** Closure-bound host capability for one admitted reusable-runtime turn. */
export type CliBackendLiveSessionCapability = {
  fingerprint: string;
  current(): CliBackendLiveSessionHandle | undefined;
  /** Retires the current process and awaits host-owned cleanup before replacement. */
  restart(): Promise<void>;
  register(handle: CliBackendLiveSessionHandle): void;
  /** Rebinds this exact admitted turn to the registered process's stable capture. */
  activate(handle: CliBackendLiveSessionHandle): void;
  remove(handle: CliBackendLiveSessionHandle): void;
};

/** Plugin-owned input sink for the admitted turn; the host revalidates authority at each effect. */
export type CliBackendMessageInjection = {
  isAvailable(): boolean;
  /**
   * True when `queueMessage` delivers `options.images` to the model;
   * otherwise, input with images waits for the next turn.
   */
  acceptsImages?: boolean;
  /**
   * Ask the host to prepare current authority and invoke the synchronous native write.
   * Resolve only after the runtime acknowledges consumption, not after the write.
   * A native transcript owner can return the accepted input and session IDs.
   */
  queueMessage(
    text: string,
    withCurrent: (submit: () => void) => Promise<void>,
    /** Per-input attribution and private context; never inherit the initial turn's. */
    options?: Pick<CliBackendExecuteContext, "promptOrigin" | "promptContext"> & {
      /** Prepared base64 images, in order; passed only when `acceptsImages` is true. */
      images?: readonly CliBackendInputImage[];
    },
  ): Promise<void | { cliSessionId: string; externalId: string }>;
};

/** One prepared image for same-turn input. */
export type CliBackendInputImage = {
  /** Base64-encoded image data. */
  data: string;
  mimeType: string;
};

/** Graceful end of the admitted turn without retiring its reusable native session. */
export type CliBackendTurnInterrupt = {
  /** Request the turn end; its execution stream must then finish normally. */
  interrupt(reason: "yield" | "source_reply"): Promise<void>;
};

/** Turn-only context that must not become an operator-authored native transcript row. */
export type CliBackendPromptContext = {
  prependContext?: string;
  appendContext?: string;
  /** Native image blocks for the opening fork input; never render them as hook text. */
  forkInputImages?: readonly CliBackendInputImage[];
};

/**
 * Exact prepared local process facts consumed by a plugin-owned execution transport.
 * @deprecated Register executeV2 and accept CliBackendExecuteContextV2.
 */
export type CliBackendExecuteContext = {
  command: string;
  /** Preserve a verified invocation name when command resolves through a PATH shim. */
  argv0?: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  promptContext?: CliBackendPromptContext;
  /**
   * `host`: OpenClaw generated or forwarded this input, rather than a person
   * typing it in this session. Apply the native non-user input marker when available.
   * Canonical transcript provenance owns its visibility and sender attribution.
   */
  promptOrigin?: "host";
  modelId: string;
  systemPrompt: string;
  sessionId?: string;
  useResume: boolean;
  abortSignal?: AbortSignal;
  /** Revalidate the host-owned run and caller before deferred credential use or dispatch. */
  assertCurrent?: () => void;
  timeoutMs: number;
  executionMode?: CliBackendExecutionMode;
  toolAvailability?: CliBackendToolAvailability;
  /** Exact host-owned reusable process lifecycle and current-turn admission. */
  liveSession?: CliBackendLiveSessionCapability;
  /** Offers same-turn input for this run; the host drops it when the run closes. */
  registerMessageInjection?: (injection: CliBackendMessageInjection) => void;
  /** Offers graceful turn interruption; the host drops the registration when this run closes. */
  registerTurnInterrupt?: (interrupt: CliBackendTurnInterrupt) => void;
  /** Optional read-only assessment outside the prompt queue; the host owns its time bound. */
  registerTurnStatus?: (status: CliBackendTurnStatus) => void;
  /** Closure-bound approval capability; retained copies fail after the run closes. */
  requestToolPermission: (
    request: CliBackendToolPermissionRequest,
  ) => Promise<CliBackendToolPermissionResult>;
  /** Closure-bound structured-input capability; retained copies fail after the run closes. */
  requestUserInput: (request: CliBackendUserInputRequest) => Promise<CliBackendUserInputResult>;
};

/** Host-issued native worktree operations for one admitted local task. */
export type CliBackendWorktreeCapability = Readonly<{
  create(request: {
    name: string;
    repository: string;
    signal?: AbortSignal;
  }): Promise<{ path: string }>;
  /** Dirty or unpushed work is retained by the canonical worktree owner. */
  remove(request: { path: string; signal?: AbortSignal }): Promise<{ removed: boolean }>;
}>;

export type CliBackendExecuteContextV2 = CliBackendExecuteContext & {
  /** Cannot be supplied or authorized by repository configuration or plugin state. */
  worktrees: CliBackendWorktreeCapability;
};

/** Plugin-owned runtime yielding the backend's existing structured stream records. */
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
  /** Agent identity used to resolve per-agent execution policy. */
  agentId?: string;
  /** Effective fast mode at spawn, after queue admission and backend preparation. */
  fastMode?: boolean;
  /** Canonical tools routed through OpenClaw; disable equivalent native tools. */
  hostOwnedTools?: readonly string[];
  useResume: boolean;
  /** The backend process is executing a native control operation. */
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

/** Sizes and trigger the CLI reports with a completed native compaction. */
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

/** Backend-owned mechanism that enforces exact per-run tool availability. */
export type CliBackendToolAvailabilityEnforcement = "execution-args" | "prepare-execution";

export type CliBackendSideQuestionToolMode = "disabled";

type CliBackendExactToolAvailabilityVersionPolicy = Readonly<{
  /** Inclusive floor for stable package releases. */
  stableMinimum: string;
  /** Inclusive floors keyed by the first SemVer prerelease identifier. */
  prereleaseMinimums?: Readonly<Record<string, string>>;
}>;

export type CliBackendNormalizeConfigContext = {
  config?: OpenClawConfig;
  backendId: string;
  agentId?: string;
};

/** Backend-owned implementation boundary for script-backed CLI executables. */
export type CliBackendRuntimeArtifactPolicy = Readonly<{
  kind: "bundled-package-tree";
  /** Exact package.json name whose complete installed tree owns inference. */
  packageName: string;
  /** Only the command itself may be the package entrypoint. */
  entrypoint: "command";
  /** Supported package release lines when a run requests exact tool availability. */
  exactToolAvailabilityVersionPolicy?: CliBackendExactToolAvailabilityVersionPolicy;
  /** Canonical basenames allowed when this backend ships a self-contained native build. */
  nativeExecutableNames?: readonly string[];
}>;

type CliCompactionValidation =
  | { ok: true; compacted?: boolean; resumeCheckpointId?: string | null; reason?: string }
  | { ok: false; reason: string };

/** Complete backend-owned contract for in-place native session compaction. */
type CliBackendManualCompaction = Readonly<{
  /** Builds the exact backend command for the resumed native session. */
  buildPrompt: (customInstructions?: string) => string;
  /** Prompt transport required by the backend control command. */
  input: "arg" | "stdin";
  /**
   * System-prompt file flag for the control process when the backend's live turns send
   * the prompt through another transport, so the control request keeps the turns' prefix.
   */
  systemPromptFileArg?: string;
  /** Confirm compaction. Omitting the checkpoint preserves it. Returning null invalidates it. */
  validateOutput: (rawOutput: string) => CliCompactionValidation;
  /** Observe complete JSONL records when the raw stdout capture can truncate the summary. */
  createJsonlValidator?: () => {
    observeLine: (line: string) => void;
    finish: () => CliCompactionValidation;
  };
}>;

/** Plugin-owned CLI backend defaults used by the text-only CLI runner. */
type CliBackendPluginBase = {
  /** Provider id used in model refs, for example `claude-cli/opus`. */
  id: string;
  /** Canonical model provider whose models this CLI backend can execute. */
  modelProvider?: string;
  /** Static command adapter owned by this plugin. */
  config: CliBackendConfig;
  /**
   * Context-engine host capabilities provided by this backend when it is
   * driven through the generic CLI runner.
   */
  contextEngineHostCapabilities?: readonly ContextEngineHostCapability[];
  /**
   * Whether embedded runs opted into `cliBackendDispatch: "subscription-auth"`
   * execute through this backend when the selected credential is
   * subscription-scoped (oauth/token) or unresolvable.
   *
   * Set only when this backend's model provider rejects or meters direct API
   * calls on subscription tokens, so the passthrough would fail or silently
   * bill outside plan limits. API-key credentials always keep the passthrough.
   */
  subscriptionAuthDispatch?: boolean;
  /**
   * Optional live-smoke metadata owned by the backend plugin.
   *
   * Keep provider-specific test wiring here instead of scattering it across
   * Docker wrappers, docs, and gateway live tests.
   */
  liveTest?: {
    defaultModelRef?: string;
    defaultImageProbe?: boolean;
    defaultMcpProbe?: boolean;
    docker?: {
      npmPackage?: string;
      binaryName?: string;
    };
  };
  /** Required whenever this backend can become a verified inference owner. */
  runtimeArtifact?: CliBackendRuntimeArtifactPolicy;
  /**
   * Whether OpenClaw should inject bundle MCP config for this backend.
   *
   * Keep this opt-in. Only backends that explicitly consume OpenClaw's bundle
   * MCP bridge should enable it.
   */
  bundleMcp?: boolean;
  /**
   * Provider-owned bundle MCP integration strategy.
   *
   * Different CLIs wire MCP through different surfaces:
   * - Claude: `--strict-mcp-config --mcp-config`
   * - Codex: `-c mcp_servers=...`
   * - Gemini: system-level `settings.json`
   */
  bundleMcpMode?: CliBundleMcpMode;
  normalizeConfig?: (
    config: CliBackendConfig,
    context?: CliBackendNormalizeConfigContext,
  ) => CliBackendConfig;
  /**
   * Backend-owned final system-prompt transform.
   *
   * Use this for tiny CLI-specific compatibility rewrites without replacing
   * the generic CLI runner or prompt builder.
   */
  transformSystemPrompt?: (ctx: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    provider: string;
    modelId: string;
    modelDisplay: string;
    agentId?: string;
    systemPrompt: string;
    /** Short IDs of OpenClaw MCP tools exposed to this invocation after policy filtering. */
    openClawMcpToolNames?: readonly string[];
  }) => string | null | undefined;
  /**
   * Backend-owned bidirectional text replacements.
   *
   * `input` applies to the system prompt and user prompt passed to the CLI.
   * `output` applies to parsed/streamed assistant text from the CLI.
   */
  textTransforms?: PluginTextTransforms;
  /**
   * Preferred auth-profile id when the caller did not explicitly lock one.
   *
   * Use this when the backend should consume a canonical OpenClaw auth profile
   * rather than ambient host auth by default.
   */
  defaultAuthProfileId?: string;
  /**
   * Session/auth epoch source policy.
   *
   * `combined` keeps the legacy "host credential + auth profile" fingerprint.
   * `profile-only` treats the selected OpenClaw auth profile as the sole auth
   * owner for session invalidation when one is present.
   */
  authEpochMode?: CliBackendAuthEpochMode;
  /**
   * Whether `prepareExecution` may auto-select a configured auth profile.
   *
   * Defaults to true for auth bridges. Set false for environment/config-only
   * hooks that do not consume OpenClaw auth profiles.
   */
  autoSelectAuthProfile?: boolean;
  /**
   * Backend-owned execution bridge.
   *
   * Use this on async run paths when the backend needs a generated auth/config
   * bridge (for example a private CLI home directory) without teaching the core
   * runner about provider-specific file formats.
   */
  prepareExecution?: (
    ctx: CliBackendPrepareExecutionContext,
  ) =>
    | Promise<CliBackendPreparedExecution | null | undefined>
    | CliBackendPreparedExecution
    | null
    | undefined;
  /**
   * Backend-owned per-run argv rewrite.
   *
   * Use this for request-scoped CLI dialect flags that should not be modeled
   * as static config, such as mapping OpenClaw thinking levels to a backend's
   * native effort flag.
   */
  resolveExecutionArgs?: CliBackendResolveExecutionArgs;
  /** Backend-owned native model id selected from validated session metadata. */
  resolveModelId?: (ctx: CliBackendResolveModelIdContext) => string;
  /** How this backend enforces an exact per-run `toolAvailability` contract. */
  toolAvailabilityEnforcement?: CliBackendToolAvailabilityEnforcement;
  /**
   * Maps the observed native list, intersected with the host selection, to equivalent
   * cron capabilities: read/write/edit/apply_patch/exec/process/web_search/web_fetch.
   * Never infer capabilities decided by unobserved model or sandbox settings.
   * Core rejects other names before grant/capture and excludes node/tool-disabled runs.
   */
  projectNativeToolAuthority?: (nativeTools: readonly string[]) => readonly string[];
  /** Native tool that only discovers schemas from the authorized MCP catalog. */
  nativeToolSearch?: string;
  /**
   * Native tools kept on OpenClaw-mediated agent turns (the backend's default or
   * the operator's selection), which otherwise expose no native tools. Core applies
   * the same list to ordinary and verified completion turns. A tool that confers a
   * capability through `projectNativeToolAuthority` is kept only while the turn's
   * tool policy allows that capability and OpenClaw's own catalog does not already
   * serve it, and its calls are refused on completion turns; caller caps,
   * restricted senders, delegated execution, and workspace-only runs still receive
   * none.
   */
  resolveManagedNativeTools?: (ctx: {
    config?: OpenClawConfig;
    agentId: string;
  }) => readonly string[];
  /**
   * Backend-owned JSONL line parser for provider-specific stream formats.
   *
   * Tool events report execution already performed by the backend. OpenClaw
   * renders them but does not treat them as host tool execution or delivery evidence.
   */
  parseJsonlEvent?: CliBackendParseJsonlEvent;
  /** Normalize backend-native failures into diagnostic codes without changing retry policy. */
  classifyErrorCode?: (message: string) => string | undefined;
  /**
   * Optional lifecycle parser kept separate from the legacy JSONL event union.
   * Existing plugins can continue exhaustively matching `parseJsonlEvent` results.
   */
  parseJsonlLifecycleEvent?: CliBackendParseJsonlLifecycleEvent;
  /**
   * Whether this CLI backend can expose native tools outside OpenClaw's tool
   * catalog. Exact restricted runs require `selectable` plus a declared
   * `toolAvailabilityEnforcement`; `always-on` backends fail closed.
   */
  nativeToolMode?: CliBackendNativeToolMode;
  /** Default local coding tools owned by OpenClaw instead of the native CLI.
   * Applies only with bundled loopback MCP, outside exact or node runs.
   * The execution-args adapter must disable the equivalent native tools.
   */
  hostOwnedTools?: readonly string[];
  /**
   * Side-question native tool behavior.
   *
   * Set to `disabled` only when `executionMode: "side-question"` reliably
   * launches the CLI without native tools, even if normal agent turns expose
   * backend-owned tools.
   */
  sideQuestionToolMode?: CliBackendSideQuestionToolMode;
};

type CliBackendNativeCompactionContract =
  | {
      /** Backend-owned compaction for a persisted resumable CLI transcript. */
      ownsNativeCompaction: true;
      /** Optional control operation for explicit manual compaction. */
      manualCompaction?: CliBackendManualCompaction;
    }
  | {
      /** Boolean-compatible ownership for existing plugins without manual compaction. */
      ownsNativeCompaction?: boolean;
      manualCompaction?: never;
    };

export type CliBackendPlugin = CliBackendPluginBase & CliBackendNativeCompactionContract;
