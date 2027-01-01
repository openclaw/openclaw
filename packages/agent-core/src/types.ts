import type {
  AssistantHistoryMessage,
  AssistantMessage,
  AssistantMessageEvent,
  ImageContent,
  Message,
  Model,
  ModelThinkingLevel,
  PreparedSystemPrompt,
  SimpleStreamOptions,
  StreamFn as LlmStreamFn,
  TextContent,
  Tool,
  ToolResultMessage,
} from "@openclaw/llm-core";
import type { Static, TSchema } from "typebox";
import type { ToolInterruptions } from "./tool-interruption.js";
import type { ToolRepeatState, ToolRepeatVerdict } from "./tool-repeat-guard.js";

export type StreamFn = LlmStreamFn;

export type ToolExecutionMode = "sequential" | "parallel";

export type QueueMode = "all" | "one-at-a-time";

export type AgentToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

export interface BeforeToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface DeferredToolCallContext {
  assistantMessage: AssistantMessage;
  toolCall: AgentToolCall;
  context: AgentContext;
}

export interface AfterToolCallResult {
  content?: (TextContent | ImageContent)[];
  details?: unknown;
  isError?: boolean;
  terminate?: boolean;
}

export interface BeforeToolCallContext extends DeferredToolCallContext {
  args: unknown;
}

export interface AfterToolCallContext extends BeforeToolCallContext {
  result: AgentToolResult<unknown>;
  isError: boolean;
}

export type ToolPreExecutionErrorKind = "argument-validation" | "unknown-tool";

export interface AfterToolOutcomeContext extends AfterToolCallContext {
  executionStarted: boolean;
  errorKind?: ToolPreExecutionErrorKind;
}

export interface ShouldStopAfterTurnContext {
  message: AssistantMessage;
  toolResults: ToolResultMessage[];
  context: AgentContext;
  newMessages: AgentMessage[];
}

export type AgentLoopContinuationUpdate = Pick<AgentContext, "systemPrompt" | "tools">;

export interface AgentLoopTurnUpdate {
  stop?: boolean;
  prepareContinuation?: (
    context: AgentContext,
  ) => AgentLoopContinuationUpdate | Promise<AgentLoopContinuationUpdate>;
  context?: AgentContext;
  model?: Model;
  thinkingLevel?: ThinkingLevel;
}

export interface PrepareNextTurnContext extends ShouldStopAfterTurnContext {}

export interface AgentLoopConfig extends SimpleStreamOptions {
  repetitionGuard?: "standard" | "aggressive";
  /** @internal Call-scoped cancellation owned by the active Agent. */
  toolInterruptions?: ToolInterruptions;
  model: Model;
  thinkingLevel?: ThinkingLevel;

  convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;

  transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;

  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

  onResponseCompleted?: (message: AssistantHistoryMessage) => Promise<void> | void;

  shouldStopAfterTurn?: (context: ShouldStopAfterTurnContext) => boolean | Promise<boolean>;

  prepareNextTurn?: (
    context: PrepareNextTurnContext,
  ) => AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>;

  getSteeringMessages?: () => Promise<AgentMessage[]>;

  getFollowUpMessages?: () => Promise<AgentMessage[]>;

  consumeQueuedMessageCancellation?: (message: AgentMessage) => boolean;

  toolExecution?: ToolExecutionMode;

  beforeToolCall?: (
    context: BeforeToolCallContext,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;

  /**
   * @internal OpenClaw-owned turn completion. Runs once after every tool call from one
   * assistant message has settled; returning true ends the turn even when not every
   * result asked to terminate. Not a plugin or session SDK hook.
   */
  completesToolTurn?: (context: {
    message: AssistantMessage;
    toolResults: ToolResultMessage[];
    terminalToolCallIds: ReadonlySet<string>;
    inputScope: object;
  }) => boolean;

  toolRepeatGuard?: boolean;
  toolRepeatRecoveryAttempts?: number;
  enforceFinalTag?: boolean;
  resumeToolRepeatInput?: boolean;

  /** @internal Preserves the repeat streak across Agent.continue() retries. */
  toolRepeatState?: ToolRepeatState;

  /** @internal Host diagnostics for each repeat note or stop. */
  onToolRepeat?: (verdict: ToolRepeatVerdict) => void;

  resolveDeferredTool?: (
    context: DeferredToolCallContext,
    signal?: AbortSignal,
  ) => Promise<AgentTool | undefined> | AgentTool | undefined;

  afterToolCall?: (
    context: AfterToolCallContext,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult | undefined>;

  afterToolOutcome?: (
    context: AfterToolOutcomeContext,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult | undefined>;
}

export type ThinkingLevel = ModelThinkingLevel;

export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  timestamp: number;
  excludeFromContext?: boolean;
}

export interface CustomMessage<T = unknown> {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  excludeFromContext?: boolean;
  details?: T;
  timestamp: number;
}

export interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string;
  timestamp: number;
}

export interface CompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number | string;
  tokensAfter?: number;
  firstKeptEntryId?: string;
  details?: unknown;
}

export interface CustomAgentMessages {
  bashExecution: BashExecutionMessage;
  custom: CustomMessage;
  branchSummary: BranchSummaryMessage;
  compactionSummary: CompactionSummaryMessage;
}

export type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages];

export interface AgentState {
  systemPrompt: string;
  model: Model;
  thinkingLevel: ThinkingLevel;
  set tools(tools: AgentTool[]);
  get tools(): AgentTool[];
  set messages(messages: AgentMessage[]);
  get messages(): AgentMessage[];
  readonly isStreaming: boolean;
  readonly streamingMessage?: AgentMessage;
  readonly pendingToolCalls: ReadonlySet<string>;
  readonly errorMessage?: string;
}

export interface AgentToolProgress {
  text: string;
  visibility: "channel";
  privacy: "public";
  id?: string;
}

export interface AgentToolResult<T> {
  content: (TextContent | ImageContent)[];
  details: T;
  progress?: AgentToolProgress;
  terminate?: boolean;
}

export type AgentToolUpdateCallback<T = unknown> = (partialResult: AgentToolResult<T>) => void;

export type ToolResultContentSource = "network";

export interface AgentTool<
  TParameters extends TSchema = TSchema,
  TDetails = unknown,
> extends Tool<TParameters> {
  label: string;
  outputSchema?: TSchema;
  hideFromChannelProgress?: boolean;
  resultContentSource?: ToolResultContentSource;
  prepareArguments?: (args: unknown) => Static<TParameters>;
  execute: (
    toolCallId: string,
    params: Static<TParameters>,
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<TDetails>,
  ) => Promise<AgentToolResult<TDetails>>;
  executionMode?: ToolExecutionMode;
  interruptible?: true | ((args: unknown) => boolean);
  repeatable?: ToolRepeatable;
}

export type ToolRepeatableTarget = true | { readonly actions: readonly string[] };

export type ToolRepeatable =
  | ToolRepeatableTarget
  | {
      readonly dispatch: {
        readonly targets: Readonly<Record<string, ToolRepeatableTarget>>;
        readonly aliases: Readonly<Record<string, string>>;
      };
    };

export interface AgentContext {
  systemPrompt: string;
  preparedSystemPrompt?: PreparedSystemPrompt;
  messages: AgentMessage[];
  tools?: AgentTool[];
}

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AssistantMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  | {
      type: "message_update";
      message: AssistantMessage;
      assistantMessageEvent: AssistantMessageEvent;
      holdForToolSettlement?: true;
    }
  | {
      type: "message_end";
      message: AgentMessage;
      responseContinues?: true;
      holdForToolSettlement?: true;
    }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args: unknown;
      hideFromChannelProgress?: boolean;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args: unknown;
      partialResult: unknown;
      hideFromChannelProgress?: boolean;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      assistantTurnId?: string;
      toolName: string;
      result: unknown;
      isError: boolean;
      executionStarted?: boolean;
      errorKind?: ToolPreExecutionErrorKind;
      hideFromChannelProgress?: boolean;
    };
