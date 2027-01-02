export type AcpRuntimePromptMode = "prompt" | "steer";

export type AcpRuntimeSessionMode = "persistent" | "oneshot";

export type AcpSessionUpdateTag =
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "usage_update"
  | "available_commands_update"
  | "current_mode_update"
  | "config_option_update"
  | "session_info_update"
  | "plan"
  | "compaction_update"
  | "compaction_summary_chunk"
  | (string & {});

export type AcpRuntimeControl = "session/set_mode" | "session/set_config_option" | "session/status";

export type AcpRuntimeHandle = {
  lastRequestId?: string | null;
  sessionKey: string;
  agentId?: string;
  backend: string;
  runtimeSessionName: string;
  cwd?: string;
  acpxRecordId?: string;
  backendSessionId?: string;
  agentSessionId?: string;
  appliedModel?: { kind: "applied"; model: string } | { kind: "dropped" };
  appliedThinking?: { kind: "applied"; thinking: string } | { kind: "dropped" };
};

export type AcpRuntimeEnsureInput = {
  sessionKey: string;
  agentId?: string;
  persistedHandle?: AcpRuntimeHandle;
  agent: string;
  mode: AcpRuntimeSessionMode;
  resumeSessionId?: string;
  model?: string;
  modelExplicit?: boolean;
  thinking?: string;
  thinkingExplicit?: boolean;
  cwd?: string;
  env?: Record<string, string>;
};

export type AcpRuntimeTurnAttachment = {
  mediaType: string;
  data: string;
};

export type AcpJsonRpcId = string | number | null;

export type AcpElicitationMeta = Record<string, unknown> | null;

export type AcpElicitationRequest = {
  mode: string;
  message: string;
  [key: string]: unknown;
};

export type AcpElicitationContentValue = string | number | boolean | string[];

export type AcpElicitationResponse =
  | {
      action: "accept";
      content?: Record<string, AcpElicitationContentValue> | null;
      _meta?: AcpElicitationMeta;
    }
  | { action: "decline"; _meta?: AcpElicitationMeta }
  | { action: "cancel"; _meta?: AcpElicitationMeta };

export type AcpElicitationContext = {
  requestId: AcpJsonRpcId;
  signal: AbortSignal;
};

export type AcpElicitationHandler = (
  request: AcpElicitationRequest,
  context: AcpElicitationContext,
) => Promise<AcpElicitationResponse>;

export type AcpRuntimeApprovalRequest = {
  title: string;
  description: string;
  detail?: string;
  warning?: string;
  toolName: string;
  toolCallId?: string;
  canAllow: boolean;
  signal: AbortSignal;
};

export type AcpRuntimeApprovalOutcome =
  | { decision: "allow" | "deny" }
  | { decision: null; reason: "no-route" | "expired" | "cancelled" | "unavailable" };

export type AcpRuntimeTurnApprovals = {
  request: (request: AcpRuntimeApprovalRequest) => Promise<AcpRuntimeApprovalOutcome>;
};

/** Which OpenClaw tool selection the backend needs for this turn. */
export type AcpRuntimeToolLoopbackRequest = Readonly<{
  tools: "plugin" | "openclaw";
}>;

/**
 * One per-turn OpenClaw MCP server bound to this exact backend attempt. Core
 * owns its grant and closes it when the attempt ends. `stdio` reaches the same
 * server for agents without HTTP MCP.
 */
export type AcpRuntimeToolLoopback = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  stdio: Readonly<{
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
  }>;
  toolNames: readonly string[];
}>;

export type AcpRuntimeTurnHost = Readonly<{
  approvals?: AcpRuntimeTurnApprovals;
  openToolLoopback?: (
    request: AcpRuntimeToolLoopbackRequest,
  ) => Promise<AcpRuntimeToolLoopback | undefined>;
}>;

export type AcpRuntimeTurnInput = {
  handle: AcpRuntimeHandle;
  text: string;
  attachments?: AcpRuntimeTurnAttachment[];
  mode: AcpRuntimePromptMode;
  requestId: string;
  signal?: AbortSignal;
  onElicitation?: AcpElicitationHandler;
  host?: AcpRuntimeTurnHost;
};

export type AcpRuntimeCapabilities = {
  controls: AcpRuntimeControl[];
  configOptionKeys?: string[];
};

export type AcpRuntimeConfigOptionResult = {
  configOptions: Array<{
    id: string;
    category?: string | null;
    currentValue: string | boolean;
    options?: Array<{ value: string }> | Array<{ options: Array<{ value: string }> }>;
  }>;
};

/** Token counts one ACP turn consumed, as the backend reported them. */
export type AcpRuntimeTurnUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
};

export type AcpRuntimeStatus = {
  lastRequestId?: string;
  /** Per-turn token usage, keyed by the request id the turn was admitted with. */
  usage?: { perRequest?: Record<string, AcpRuntimeTurnUsage> };
  summary?: string;
  acpxRecordId?: string;
  backendSessionId?: string;
  agentSessionId?: string;
  details?: Record<string, unknown>;
};

export type AcpRuntimeDoctorReport = {
  ok: boolean;
  code?: string;
  message: string;
  installCommand?: string;
  details?: string[];
};

export type AcpRuntimeEvent =
  | {
      type: "text_delta";
      text: string;
      stream?: "output" | "thought";
      tag?: AcpSessionUpdateTag;
    }
  | {
      type: "status";
      text: string;
      tag?: AcpSessionUpdateTag;
      used?: number;
      size?: number;
      compaction?: {
        compactionId: string;
        status?: string;
        summary?: string;
        error?: string;
      };
    }
  | {
      type: "tool_call";
      text: string;
      tag?: AcpSessionUpdateTag;
      toolCallId?: string;
      status?: string;
      title?: string;
      kind?:
        | "read"
        | "edit"
        | "delete"
        | "move"
        | "search"
        | "execute"
        | "fetch"
        | "switch_mode"
        | "think"
        | "other";
      rawInput?: unknown;
    }
  | {
      type: "done";
      status?: "completed" | "cancelled";
      stopReason?: string;
    }
  | ({ type: "error" } & AcpRuntimeTurnResultError);

export type AcpRuntimeTurnResultError = {
  message: string;
  code?: string;
  detailCode?: string;
  retryable?: boolean;
};

export type AcpRuntimeTurnResult =
  | {
      status: "completed";
      stopReason?: string;
    }
  | {
      status: "cancelled";
      stopReason?: string;
    }
  | {
      status: "failed";
      error: AcpRuntimeTurnResultError;
    };

export interface AcpRuntimeTurn {
  readonly requestId: string;
  readonly promptStarted?: Promise<void>;
  readonly events: AsyncIterable<AcpRuntimeEvent>;
  readonly result: Promise<AcpRuntimeTurnResult>;
  cancel(input?: { reason?: string }): Promise<void>;
  closeStream(input?: { reason?: string }): Promise<void>;
}

export interface AcpRuntime {
  readonly ownerAwareSessions?: 1;
  ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle>;

  startTurn?(input: AcpRuntimeTurnInput): AcpRuntimeTurn;

  runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent>;

  getCapabilities?(input: {
    handle?: AcpRuntimeHandle;
  }): Promise<AcpRuntimeCapabilities> | AcpRuntimeCapabilities;

  getStatus?(input: { handle: AcpRuntimeHandle; signal?: AbortSignal }): Promise<AcpRuntimeStatus>;

  setMode?(input: { handle: AcpRuntimeHandle; mode: string }): Promise<void>;

  setConfigOption?(input: {
    handle: AcpRuntimeHandle;
    key: string;
    value: string;
    retainConnection?: boolean;
  }): Promise<AcpRuntimeConfigOptionResult | void>;

  doctor?(): Promise<AcpRuntimeDoctorReport>;

  prepareFreshSession?(input: {
    sessionKey: string;
    agentId?: string;
    persistedHandle?: AcpRuntimeHandle;
  }): Promise<void>;

  cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void>;

  close(input: {
    handle: AcpRuntimeHandle;
    reason: string;
    discardPersistentState?: boolean;
  }): Promise<void>;
}
